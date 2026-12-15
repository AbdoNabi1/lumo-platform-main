import { beforeEach, describe, expect, it, vi } from "vitest";

const getCurrentCart = vi.fn();
const createCart = vi.fn();
const addCartItem = vi.fn();
const getPublicStore = vi.fn();
const getInventory = vi.fn();
const getInventoryAll = vi.fn();

vi.mock("@/lib/runtime-api", () => ({
  getCurrentCart: (...args: unknown[]) => getCurrentCart(...args),
  createCart: (...args: unknown[]) => createCart(...args),
  addCartItem: (...args: unknown[]) => addCartItem(...args),
  getPublicStore: (...args: unknown[]) => getPublicStore(...args),
  getInventory: (...args: unknown[]) => getInventory(...args),
  getInventoryAll: (...args: unknown[]) => getInventoryAll(...args),
  changeCartItemQuantity: vi.fn(),
  clearCart: vi.fn(),
  removeCartItem: vi.fn(),
}));

const revalidatePath = vi.fn();
vi.mock("next/cache", () => ({ revalidatePath: (...args: unknown[]) => revalidatePath(...args) }));

const GUEST = "morbeh-storefront-guest-session";
const COUNT = "morbeh_cart_count";
let cookieStore = new Map<string, string>();
const cookieSet = vi.fn((name: string, value: string, _options?: unknown) => {
  cookieStore.set(name, value);
});
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = cookieStore.get(name);
      return value === undefined ? undefined : { value };
    },
    set: cookieSet,
  }),
}));

const actions = await import("./actions");

const SESSION = "00000000-0000-4000-8000-000000000001";
const cartWith = (...quantities: number[]) => ({
  id: "00000000-0000-4000-8000-000000000002",
  items: quantities.map((quantity, index) => ({ productId: `p-${index}`, quantity })),
});

beforeEach(() => {
  vi.clearAllMocks();
  cookieStore = new Map([[GUEST, SESSION]]);
  getInventory.mockResolvedValue([]);
  getPublicStore.mockResolvedValue({ name: "Lumo", currency: "EGP" });
  getCurrentCart.mockResolvedValue({
    status: 200,
    body: { cart: { id: "00000000-0000-4000-8000-000000000002", currency: "EGP", items: [] } },
  });
  createCart.mockResolvedValue({
    status: 201,
    body: { id: "00000000-0000-4000-8000-000000000002" },
  });
  addCartItem.mockResolvedValue({ status: 200, body: cartWith(3, 2) });
});

describe("addToCart does only the work the add needs", () => {
  it("never reads the stock list: the add API stores the hint but validates nothing against it", async () => {
    expect.hasAssertions();
    await actions.addToCart("p-0", 1, "v-0");
    expect(getInventory).not.toHaveBeenCalled();
    expect(getInventoryAll).not.toHaveBeenCalled();
    const body = addCartItem.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(body["inventoryAvailable"]).toBeUndefined();
  });

  it("starts the store read and the current-cart read together", async () => {
    expect.hasAssertions();
    let releaseStore: (value: unknown) => void = () => undefined;
    getPublicStore.mockReturnValue(
      new Promise((resolve) => {
        releaseStore = resolve;
      }),
    );
    const pending = actions.addToCart("p-0", 1, "v-0");
    await vi.waitFor(() => expect(getCurrentCart).toHaveBeenCalledTimes(1));
    expect(getPublicStore).toHaveBeenCalledTimes(1);
    releaseStore({ name: "Lumo", currency: "EGP" });
    expect(await pending).toEqual({ ok: true, cartCount: 5 });
  });

  it("a first add has no cart to look up: it mints the session, then creates the cart", async () => {
    expect.hasAssertions();
    cookieStore = new Map();
    expect(await actions.addToCart("p-0", 1, "v-0")).toEqual({ ok: true, cartCount: 5 });
    expect(getCurrentCart).not.toHaveBeenCalled();
    const minted = cookieStore.get(GUEST);
    expect(minted).toMatch(/^[0-9a-f-]{36}$/);
    expect(createCart).toHaveBeenCalledWith(minted, "EGP");
    expect(addCartItem).toHaveBeenCalledWith(
      "00000000-0000-4000-8000-000000000002",
      expect.objectContaining({ sessionRef: minted }),
    );
  });

  it("mints no session when the store cannot be read", async () => {
    expect.hasAssertions();
    cookieStore = new Map();
    getPublicStore.mockResolvedValue(null);
    expect(await actions.addToCart("p-0", 1, "v-0")).toEqual({ ok: false, reason: "network" });
    expect(cookieSet).not.toHaveBeenCalled();
    expect(createCart).not.toHaveBeenCalled();
    expect(addCartItem).not.toHaveBeenCalled();
  });

  it("an unreadable current-cart answer still fails with network, adding nothing", async () => {
    expect.hasAssertions();
    getCurrentCart.mockResolvedValue({ status: 502, body: null });
    expect(await actions.addToCart("p-0", 1, "v-0")).toEqual({ ok: false, reason: "network" });
    expect(addCartItem).not.toHaveBeenCalled();
  });
});

describe("addToCart does not re-render the page it was clicked on", () => {
  it("returns the new count and neither revalidates nor writes the count cookie", async () => {
    expect.hasAssertions();
    expect(await actions.addToCart("p-0", 1, "v-0")).toEqual({ ok: true, cartCount: 5 });
    expect(revalidatePath).not.toHaveBeenCalled();
    expect(cookieSet.mock.calls.filter(([name]) => name === COUNT)).toEqual([]);
    expect(cookieSet).not.toHaveBeenCalled();
  });

  it("answers cartCount null when the body has no readable lines", async () => {
    expect.hasAssertions();
    addCartItem.mockResolvedValue({ status: 200, body: {} });
    expect(await actions.addToCart("p-0", 1, "v-0")).toEqual({ ok: true, cartCount: null });
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("a failed add reports the same reasons as before and carries no count", async () => {
    expect.hasAssertions();
    addCartItem.mockResolvedValue({ status: 404, body: null });
    expect(await actions.addToCart("p-0", 1, "v-0")).toEqual({ ok: false, reason: "ownership" });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});
