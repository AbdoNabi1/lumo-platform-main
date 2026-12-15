import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import type { CartSummary } from "@/lib/runtime-api";
import type { ResolvedCartLine } from "@/lib/cart";
import { CartView } from "./cart-view";

const api = vi.hoisted(() => ({ current: vi.fn(), start: vi.fn(), items: vi.fn() }));
const effects = vi.hoisted(() => ({
  push: vi.fn(),
  set: vi.fn(),
  del: vi.fn(),
  revalidate: vi.fn(),
}));
vi.mock("@/lib/runtime-api", () => ({
  getCurrentCart: api.current,
  startCheckout: api.start,
  loadCheckoutItems: api.items,
}));
vi.mock("@/app/(store)/cart/actions", () => ({
  changeQuantity: vi.fn(),
  removeItem: vi.fn(),
  clearCart: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: effects.push }) }));
vi.mock("next/cache", () => ({ revalidatePath: effects.revalidate }));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "morbeh-storefront-guest-session"
        ? { value: "session-a" }
        : name === "morbeh_checkout_session"
          ? { value: "old" }
          : undefined,
    set: effects.set,
    delete: effects.del,
  }),
  headers: async () => ({ get: () => null }),
}));

const cart: CartSummary = {
  id: "cart-1",
  status: "active",
  currency: "USD",
  isGuest: true,
  items: [],
  subtotalAmountMinor: 1000,
};
const line: ResolvedCartLine = {
  productId: "p1",
  variantId: null,
  variantTitle: null,
  name: "Item",
  slug: "item",
  quantity: 1,
  unitPriceAmountMinor: 1000,
  currency: "USD",
  lineTotalAmountMinor: 1000,
  imageUrl: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  api.start.mockResolvedValue({ status: 201, body: { id: "checkout-1" } });
  api.items.mockResolvedValue({ status: 200, body: {} });
});

describe("CartView real action current-cart preflight", () => {
  it.each([
    ["en", "empty", null],
    ["en", "replacement", { ...cart, id: "cart-2" }],
    ["ar", "empty", null],
    ["ar", "replacement", { ...cart, id: "cart-2" }],
  ] as const)(
    "offers localized fresh cart for %s %s without writes",
    async (locale, _kind, current) => {
      expect.hasAssertions();
      const t = locale === "en" ? en : ar;
      api.current.mockResolvedValue({ status: 200, body: { cart: current } });
      render(<CartView cart={cart} lines={[line]} t={t} locale={locale} />);
      fireEvent.click(screen.getByRole("button", { name: t.cart.proceedToCheckout }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(t.checkout.cartConflict);
      const links = within(alert).getAllByRole("link");
      expect(links).toHaveLength(1);
      expect(links[0]).toHaveTextContent(t.checkout.backToCart);
      expect(links[0]?.tagName).toBe("A");
      expect(links[0]).toHaveAttribute("href", "/cart");
      expect(screen.queryByText(t.cart.checkoutErrorBody)).not.toBeInTheDocument();
      expect(api.start).not.toHaveBeenCalled();
      expect(api.items).not.toHaveBeenCalled();
      expect(effects.set).not.toHaveBeenCalled();
      expect(effects.del).not.toHaveBeenCalled();
      expect(effects.revalidate).not.toHaveBeenCalled();
      expect(effects.push).not.toHaveBeenCalled();
    },
  );

  it("continues through the real action for a matching cart", async () => {
    expect.hasAssertions();
    api.current.mockResolvedValue({ status: 200, body: { cart } });
    render(<CartView cart={cart} lines={[line]} t={en} locale="en" />);
    fireEvent.click(screen.getByRole("button", { name: en.cart.proceedToCheckout }));
    await waitFor(() => expect(effects.push).toHaveBeenCalledWith("/checkout"));
    expect(api.start).toHaveBeenCalledWith("session-a", "cart-1", "USD");
    expect(api.items).toHaveBeenCalledWith("checkout-1", "session-a", "cart-1");
    expect(effects.set).toHaveBeenCalledWith(
      "morbeh_checkout_session",
      "checkout-1",
      expect.anything(),
    );
    expect(effects.revalidate).toHaveBeenCalledWith("/checkout");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
