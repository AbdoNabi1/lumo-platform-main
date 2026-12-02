import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "@testing-library/react";
import { DEFAULT_PUBLIC_CHECKOUT_SETTINGS } from "@/lib/checkout-settings-model";

const jar = vi.hoisted(() => ({ session: undefined as string | undefined }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: () => (jar.session === undefined ? undefined : { value: jar.session }),
  }),
}));
vi.mock("@/lib/request-locale", () => ({
  getRequestLocale: async () => "en",
  getPreviewToken: async () => null,
}));
const resolveCurrentCart = vi.hoisted(() => vi.fn());
vi.mock("@/lib/cart", () => ({ GUEST_SESSION_COOKIE: "guest", resolveCurrentCart }));
const loadCheckoutSettings = vi.hoisted(() => vi.fn());
vi.mock("@/lib/checkout-settings", () => ({ loadCheckoutSettings }));
const cartView = vi.hoisted(() => vi.fn());
vi.mock("@/components/cart-view", () => ({
  CartView: (props: unknown) => {
    cartView(props);
    return null;
  },
}));
vi.mock("@/components/cart-count-sync", () => ({ CartCountSync: () => null }));
// CartFreshness (a client guard around the page body) needs the app router, which a unit render has not.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const { default: CartPage } = await import("./page");

const SESSION = "00000000-0000-4000-8000-000000000001";
const SETTINGS = { ...DEFAULT_PUBLIC_CHECKOUT_SETTINGS, cartLineLimit: 3 };
const okCart = {
  status: "ok" as const,
  cart: { id: "00000000-0000-4000-8000-000000000002", items: [{ quantity: 1 }] },
  lines: [{ quantity: 1 }],
};

afterEach(() => {
  vi.clearAllMocks();
  jar.session = undefined;
});

describe("the cart page reads the cart and the checkout settings together", () => {
  it("asks for the settings while the cart read is still pending", async () => {
    expect.hasAssertions();
    jar.session = SESSION;
    let releaseCart: (value: unknown) => void = () => undefined;
    resolveCurrentCart.mockReturnValue(
      new Promise((resolve) => {
        releaseCart = resolve;
      }),
    );
    loadCheckoutSettings.mockResolvedValue(SETTINGS);

    const rendering = CartPage();
    await vi.waitFor(() => expect(loadCheckoutSettings).toHaveBeenCalledTimes(1));
    expect(resolveCurrentCart).toHaveBeenCalledWith(SESSION);
    releaseCart(okCart);
    render(await rendering);

    expect(cartView).toHaveBeenCalledWith(expect.objectContaining({ settings: SETTINGS }));
  });

  it("a visitor with no session has no cart: no runtime read for the settings either", async () => {
    expect.hasAssertions();
    resolveCurrentCart.mockResolvedValue({ status: "empty" });
    render(await CartPage());
    expect(loadCheckoutSettings).not.toHaveBeenCalled();
    expect(cartView).not.toHaveBeenCalled();
  });

  it("an empty or unreadable cart shows its panel and never reaches CartView", async () => {
    expect.hasAssertions();
    jar.session = SESSION;
    loadCheckoutSettings.mockResolvedValue(SETTINGS);
    resolveCurrentCart.mockResolvedValueOnce({ status: "empty" });
    render(await CartPage());
    resolveCurrentCart.mockResolvedValueOnce({ status: "error" });
    render(await CartPage());
    expect(cartView).not.toHaveBeenCalled();
  });
});
