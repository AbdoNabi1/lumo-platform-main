import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";

/**
 * The cart page echoes the write stamp it was rendered under (read from the stamp cookie the request
 * carried), so the client can tell a render cached before a later cart write from a fresh one. It wraps
 * every state (lines, empty, unreadable) in the guard: an empty cart restored by Back needs it too.
 */
const jar = vi.hoisted(() => ({ values: {} as Record<string, string> }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name in jar.values ? { value: jar.values[name] } : undefined),
  }),
}));
vi.mock("@/lib/request-locale", () => ({
  getRequestLocale: async () => "en",
  getPreviewToken: async () => null,
}));
const resolveCurrentCart = vi.hoisted(() => vi.fn());
vi.mock("@/lib/cart", () => ({ GUEST_SESSION_COOKIE: "guest", resolveCurrentCart }));
vi.mock("@/lib/checkout-settings", () => ({
  loadCheckoutSettings: async () =>
    (await import("@/lib/checkout-settings-model")).DEFAULT_PUBLIC_CHECKOUT_SETTINGS,
}));
vi.mock("@/components/cart-view", () => ({ CartView: () => null }));
const guard = vi.hoisted(() => vi.fn());
vi.mock("@/components/cart-freshness", () => ({
  CartFreshness: ({
    renderedStamp,
    children,
  }: {
    renderedStamp: number;
    children: React.ReactNode;
  }) => {
    guard(renderedStamp);
    return <div data-testid="guard">{children}</div>;
  },
}));
const synced = vi.hoisted(() => vi.fn());
vi.mock("@/components/cart-count-sync", () => ({
  CartCountSync: (props: { count: number; renderedStamp?: number }) => {
    synced(props);
    return null;
  },
}));
const { default: CartPage } = await import("./page");

afterEach(() => {
  vi.clearAllMocks();
  jar.values = {};
});

const okCart = {
  status: "ok" as const,
  cart: { id: "00000000-0000-4000-8000-000000000001", items: [{ quantity: 2 }] },
  lines: [{ quantity: 2 }],
};

describe("CartPage and the write stamp", () => {
  it("passes the stamp cookie to the guard and to the badge sync", async () => {
    expect.hasAssertions();
    jar.values = { guest: "s", morbeh_cart_stamp: "1800000000123" };
    resolveCurrentCart.mockResolvedValue(okCart);

    const { getByTestId } = render(await CartPage());

    expect(guard).toHaveBeenCalledWith(1_800_000_000_123);
    expect(synced).toHaveBeenCalledWith({ count: 2, renderedStamp: 1_800_000_000_123 });
    expect(getByTestId("guard")).toBeInTheDocument();
  });

  it("treats a missing or garbled stamp as 0", async () => {
    expect.hasAssertions();
    resolveCurrentCart.mockResolvedValue(okCart);
    render(await CartPage());
    jar.values = { morbeh_cart_stamp: "garbage" };
    render(await CartPage());
    expect(guard).toHaveBeenNthCalledWith(1, 0);
    expect(guard).toHaveBeenNthCalledWith(2, 0);
  });

  it("guards the empty and the unreadable cart too", async () => {
    expect.hasAssertions();
    jar.values = { guest: "s", morbeh_cart_stamp: "5" };
    resolveCurrentCart.mockResolvedValueOnce({ status: "empty" });
    render(await CartPage());
    resolveCurrentCart.mockResolvedValueOnce({ status: "error" });
    render(await CartPage());
    expect(guard).toHaveBeenCalledTimes(2);
    expect(guard).toHaveBeenCalledWith(5);
  });
});
