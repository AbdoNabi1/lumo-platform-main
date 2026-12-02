import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

const request = vi.hoisted(() => ({ token: null as string | null }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/request-locale", () => ({
  getRequestLocale: async () => "en",
  getPreviewToken: async () => request.token,
}));
const resolveCurrentCart = vi.hoisted(() => vi.fn());
vi.mock("@/lib/cart", () => ({ GUEST_SESSION_COOKIE: "guest", resolveCurrentCart }));
vi.mock("@/lib/checkout-settings", () => ({
  loadCheckoutSettings: async () =>
    (await import("@/lib/checkout-settings-model")).DEFAULT_PUBLIC_CHECKOUT_SETTINGS,
}));
vi.mock("@/components/cart-view", () => ({ CartView: () => null }));
const synced = vi.hoisted(() => vi.fn());
vi.mock("@/components/cart-count-sync", () => ({
  CartCountSync: ({ count }: { count: number }) => {
    synced(count);
    return null;
  },
}));
// CartFreshness (a client guard around the page body) needs the app router, which a unit render has not.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const { default: CartPage } = await import("./page");

afterEach(() => vi.clearAllMocks());

const okCart = (...quantities: number[]) => ({
  status: "ok" as const,
  cart: { id: "cart-1", items: quantities.map((quantity) => ({ quantity })) },
  lines: quantities.map((quantity) => ({ quantity })),
});

describe("CartPage heals the header bubble's cookie", () => {
  it("syncs the real total quantity of the cart it just read", async () => {
    expect.hasAssertions();
    request.token = null;
    resolveCurrentCart.mockResolvedValue(okCart(3, 2));
    render(await CartPage());
    expect(synced).toHaveBeenCalledWith(5);
  });

  it("syncs 0 for an empty cart", async () => {
    expect.hasAssertions();
    request.token = null;
    resolveCurrentCart.mockResolvedValue({ status: "empty" });
    render(await CartPage());
    expect(synced).toHaveBeenCalledWith(0);
  });

  it("says nothing when the cart could not be read", async () => {
    expect.hasAssertions();
    request.token = null;
    resolveCurrentCart.mockResolvedValue({ status: "error" });
    render(await CartPage());
    expect(synced).not.toHaveBeenCalled();
  });

  it("does nothing in a preview (view-only)", async () => {
    expect.hasAssertions();
    request.token = "tok";
    render(await CartPage());
    expect(synced).not.toHaveBeenCalled();
    expect(resolveCurrentCart).not.toHaveBeenCalled();
  });
});
