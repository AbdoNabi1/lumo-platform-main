import { beforeEach, describe, expect, it, vi } from "vitest";

const completeCheckoutApi = vi.fn();

vi.mock("@/lib/runtime-api", () => ({
  completeCheckout: (...args: unknown[]) => completeCheckoutApi(...args),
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

beforeEach(() => {
  cookieStore = new Map([
    ["morbeh-storefront-guest-session", "session-a"],
    ["morbeh_cart_count", "3"],
  ]);
  vi.clearAllMocks();
});

describe("completeCheckout and the header bubble", () => {
  it("sets the count to 0 once the order is placed", async () => {
    expect.hasAssertions();
    completeCheckoutApi.mockResolvedValue({ status: 200, body: { orderRef: "order-1" } });

    expect(await actions.completeCheckout("checkout-1")).toEqual({
      ok: true,
      checkoutSessionId: "checkout-1",
    });

    expect(countWrites()).toHaveLength(1);
    expect(countWrites()[0]?.[1]).toBe("0");
    expect(countWrites()[0]?.[2]).toMatchObject({ path: "/", httpOnly: false, sameSite: "lax" });
  });

  it("leaves the count alone when completion fails (the cart is still there)", async () => {
    expect.hasAssertions();
    completeCheckoutApi.mockResolvedValue({ status: 409, body: { code: "OUT_OF_STOCK" } });
    expect(await actions.completeCheckout("checkout-1")).toEqual({
      ok: false,
      reason: "out-of-stock",
    });
    completeCheckoutApi.mockResolvedValue({ status: 500, body: null });
    await actions.completeCheckout("checkout-1");
    expect(countWrites()).toHaveLength(0);
  });
});
