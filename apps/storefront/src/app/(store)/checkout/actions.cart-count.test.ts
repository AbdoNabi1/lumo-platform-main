import { beforeEach, describe, expect, it, vi } from "vitest";

const KEY = "0b0e6c5e-5d5b-4a58-8f3f-5a1c2f9d7e11";

const completeCheckoutApi = vi.fn();
const getCurrentCart = vi.fn();

vi.mock("@/lib/runtime-api", () => ({
  completeCheckout: (...args: unknown[]) => completeCheckoutApi(...args),
  getCurrentCart: (...args: unknown[]) => getCurrentCart(...args),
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
    delete: vi.fn(),
  }),
  headers: async () => ({ get: () => null }),
}));

const actions = await import("./actions");

function countWrites(): readonly (readonly unknown[])[] {
  return cookieSet.mock.calls.filter(([name]) => name === "morbeh_cart_count");
}

/** The Runtime API's current-cart answer for a cart with these line quantities. */
function currentCart(...quantities: number[]): { status: number; body: unknown } {
  return {
    status: 200,
    body: {
      cart: {
        id: "cart-9",
        status: "active",
        currency: "USD",
        isGuest: true,
        subtotalAmountMinor: 0,
        items: quantities.map((quantity, index) => ({ productId: `p${index}`, quantity })),
      },
    },
  };
}

beforeEach(() => {
  cookieStore = new Map([
    ["morbeh-storefront-guest-session", "session-a"],
    ["morbeh_cart_count", "3"],
  ]);
  vi.clearAllMocks();
  getCurrentCart.mockReset();
  completeCheckoutApi.mockReset();
});

describe("completeCheckout and the header bubble — the authoritative current cart decides", () => {
  it("an ordinary cart checkout leaves no current cart: the result carries 0 (and no cookie is written in the action)", async () => {
    expect.hasAssertions();
    completeCheckoutApi.mockResolvedValue({ status: 200, body: { orderRef: "order-1" } });
    getCurrentCart.mockResolvedValue({ status: 200, body: { cart: null } });

    expect(await actions.completeCheckout("checkout-1", KEY)).toEqual({
      ok: true,
      checkoutSessionId: "checkout-1",
      cartCount: 0,
    });

    expect(getCurrentCart).toHaveBeenCalledWith("session-a");
    expect(countWrites()).toHaveLength(0);
    expect(cookieSet).not.toHaveBeenCalled();
  });

  it("an invoice checkout leaves the shopper's own cart alone: the result carries that cart's quantity, not 0", async () => {
    expect.hasAssertions();
    completeCheckoutApi.mockResolvedValue({
      status: 200,
      body: { orderRef: "order-2", draftInvoice: { draftNumber: "D3" } },
    });
    getCurrentCart.mockResolvedValue(currentCart(2, 1));

    const result = await actions.completeCheckout("checkout-invoice", KEY);

    expect(result).toEqual({ ok: true, checkoutSessionId: "checkout-invoice", cartCount: 3 });
    expect(countWrites()).toHaveLength(0);
  });

  it("a replayed completion reports whatever cart is current now, never a blanket 0", async () => {
    expect.hasAssertions();
    // The checkout was completed before; the shopper has since started a new cart of 4.
    completeCheckoutApi.mockResolvedValue({ status: 200, body: { orderRef: "order-1" } });
    getCurrentCart.mockResolvedValue(currentCart(4));

    expect(await actions.completeCheckout("checkout-1", KEY)).toMatchObject({
      ok: true,
      cartCount: 4,
    });
  });

  it("an unreadable current cart reports no count (null), so the client leaves the cookie alone", async () => {
    expect.hasAssertions();
    completeCheckoutApi.mockResolvedValue({ status: 200, body: { orderRef: "order-1" } });
    getCurrentCart.mockResolvedValue({ status: 500, body: null });
    expect(await actions.completeCheckout("checkout-1", KEY)).toMatchObject({
      ok: true,
      cartCount: null,
    });

    getCurrentCart.mockRejectedValue(new Error("boom"));
    expect(await actions.completeCheckout("checkout-1", KEY)).toMatchObject({
      ok: true,
      cartCount: null,
    });

    getCurrentCart.mockResolvedValue({ status: 200, body: { cart: { id: "c", items: "x" } } });
    expect(await actions.completeCheckout("checkout-1", KEY)).toMatchObject({
      ok: true,
      cartCount: null,
    });
    expect(countWrites()).toHaveLength(0);
  });

  it("leaves the count alone when completion fails (the cart is still there) and does not even read the cart", async () => {
    expect.hasAssertions();
    completeCheckoutApi.mockResolvedValue({ status: 409, body: { code: "OUT_OF_STOCK" } });
    expect(await actions.completeCheckout("checkout-1", KEY)).toEqual({
      ok: false,
      reason: "out-of-stock",
    });
    completeCheckoutApi.mockResolvedValue({ status: 500, body: null });
    await actions.completeCheckout("checkout-1", KEY);
    expect(countWrites()).toHaveLength(0);
    expect(getCurrentCart).not.toHaveBeenCalled();
  });
});
