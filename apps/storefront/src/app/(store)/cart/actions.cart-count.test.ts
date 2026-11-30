import { beforeEach, describe, expect, it, vi } from "vitest";

const getCurrentCart = vi.fn();
const createCart = vi.fn();
const addCartItem = vi.fn();
const changeCartItemQuantity = vi.fn();
const removeCartItem = vi.fn();
const clearCartApi = vi.fn();
const getPublicStore = vi.fn();

vi.mock("@/lib/runtime-api", () => ({
  getCurrentCart: (...args: unknown[]) => getCurrentCart(...args),
  createCart: (...args: unknown[]) => createCart(...args),
  addCartItem: (...args: unknown[]) => addCartItem(...args),
  changeCartItemQuantity: (...args: unknown[]) => changeCartItemQuantity(...args),
  removeCartItem: (...args: unknown[]) => removeCartItem(...args),
  clearCart: (...args: unknown[]) => clearCartApi(...args),
  getPublicStore: (...args: unknown[]) => getPublicStore(...args),
  getInventory: async () => [],
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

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

const COUNT = "morbeh_cart_count";
const cartWith = (...quantities: number[]) => ({
  id: "cart-1",
  items: quantities.map((quantity, index) => ({ productId: `p-${index}`, quantity })),
});

function countWrites(): string[] {
  return cookieSet.mock.calls.filter(([name]) => name === COUNT).map(([, value]) => value);
}

beforeEach(() => {
  cookieStore = new Map([["morbeh-storefront-guest-session", "session-a"]]);
  vi.clearAllMocks();
  getPublicStore.mockResolvedValue({ name: "Lumo", currency: "EGP" });
  getCurrentCart.mockResolvedValue({
    status: 200,
    body: { cart: { id: "cart-1", currency: "EGP", items: [] } },
  });
});

describe("add returns the header bubble's count; the browser records it", () => {
  it("add: answers the cart's total QUANTITY (not its line count) and writes no cookie itself", async () => {
    expect.hasAssertions();
    addCartItem.mockResolvedValue({ status: 200, body: cartWith(3, 2) });

    expect(await actions.addToCart("p-0", 1, undefined, true)).toEqual({ ok: true, cartCount: 5 });

    expect(countWrites()).toEqual([]);
  });

  it("add: the first add (cart and session created) answers the count too", async () => {
    expect.hasAssertions();
    cookieStore = new Map();
    createCart.mockResolvedValue({ status: 201, body: { id: "cart-1" } });
    addCartItem.mockResolvedValue({ status: 200, body: cartWith(1) });

    expect(await actions.addToCart("p-0", 1, undefined, true)).toEqual({ ok: true, cartCount: 1 });

    expect(countWrites()).toEqual([]);
  });
});

describe("cart actions on /cart leave the header bubble's count in a cookie", () => {
  it("update quantity: sets the new total", async () => {
    expect.hasAssertions();
    changeCartItemQuantity.mockResolvedValue({ status: 200, body: cartWith(4) });
    expect(await actions.changeQuantity("cart-1", "p-0", 4)).toEqual({ ok: true });
    expect(countWrites()).toEqual(["4"]);
  });

  it("remove: sets what is left", async () => {
    expect.hasAssertions();
    removeCartItem.mockResolvedValue({ status: 200, body: cartWith(2) });
    expect(await actions.removeItem("cart-1", "p-1")).toEqual({ ok: true });
    expect(countWrites()).toEqual(["2"]);
  });

  it("remove the last line: sets 0", async () => {
    expect.hasAssertions();
    removeCartItem.mockResolvedValue({ status: 200, body: cartWith() });
    await actions.removeItem("cart-1", "p-0");
    expect(countWrites()).toEqual(["0"]);
  });

  it("clear: sets 0, whatever the body says", async () => {
    expect.hasAssertions();
    clearCartApi.mockResolvedValue({ status: 200, body: null });
    expect(await actions.clearCart("cart-1")).toEqual({ ok: true });
    expect(countWrites()).toEqual(["0"]);
  });

  it("leaves the cookie alone when the response has no readable lines", async () => {
    expect.hasAssertions();
    addCartItem.mockResolvedValue({ status: 200, body: {} });
    changeCartItemQuantity.mockResolvedValue({ status: 200, body: null });
    expect(await actions.addToCart("p-0", 1, undefined, true)).toEqual({
      ok: true,
      cartCount: null,
    });
    await actions.changeQuantity("cart-1", "p-0", 2);
    expect(countWrites()).toEqual([]);
  });

  it("writes nothing when the mutation fails", async () => {
    expect.hasAssertions();
    addCartItem.mockResolvedValue({ status: 500, body: null });
    changeCartItemQuantity.mockResolvedValue({ status: 404, body: null });
    removeCartItem.mockResolvedValue({ status: 500, body: null });
    clearCartApi.mockResolvedValue({ status: 500, body: null });
    await actions.addToCart("p-0", 1, undefined, true);
    await actions.changeQuantity("cart-1", "p-0", 2);
    await actions.removeItem("cart-1", "p-0");
    await actions.clearCart("cart-1");
    expect(countWrites()).toEqual([]);
  });
});
