import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { en, type Dictionary } from "@/messages/en";
import { ar } from "@/messages/ar";
import { DEFAULT_PUBLIC_CHECKOUT_SETTINGS } from "@/lib/checkout-settings-model";

const api = vi.hoisted(() => ({
  current: vi.fn(),
  products: vi.fn(),
  start: vi.fn(),
  change: vi.fn(),
  remove: vi.fn(),
  clear: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
}));
const request = vi.hoisted(() => ({ locale: "en" as "en" | "ar", preview: false }));
vi.mock("@/lib/runtime-api", () => ({
  getCurrentCart: api.current,
  getProducts: api.products,
  getInventoryAll: vi.fn(),
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({
    get: (name: string) =>
      name === "morbeh-storefront-guest-session" ? { value: "session" } : undefined,
  }),
}));
vi.mock("@/lib/request-locale", () => ({
  getRequestLocale: async () => request.locale,
  getPreviewToken: async () => (request.preview ? "preview" : null),
}));
vi.mock("@/lib/checkout-settings", () => ({
  loadCheckoutSettings: async () => DEFAULT_PUBLIC_CHECKOUT_SETTINGS,
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: api.push, refresh: api.refresh }) }));
vi.mock("@/app/(store)/cart/actions", () => ({
  changeQuantity: api.change,
  removeItem: api.remove,
  clearCart: api.clear,
}));
vi.mock("@/app/(store)/checkout/actions", () => ({ startCheckout: api.start }));
const { default: CartPage } = await import("./page");

function cart(id: "a" | "b") {
  return {
    status: 200,
    body: {
      cart: {
        id,
        status: "active",
        currency: "USD",
        isGuest: true,
        subtotalAmountMinor: 100,
        items: [
          {
            productId: id,
            variantId: null,
            sku: null,
            title: id === "a" ? "Old A" : "Fresh B",
            variantTitle: null,
            quantity: 1,
            unitPriceAmountMinor: 100,
            currency: "USD",
            lineTotalAmountMinor: 100,
          },
        ],
      },
    },
  };
}
function deferred() {
  let resolve!: (value: { ok: false; reason: "cart-conflict" }) => void;
  const promise = new Promise<{ ok: false; reason: "cart-conflict" }>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  api.start.mockReset();
  request.locale = "en";
  request.preview = false;
  document.cookie = "morbeh_cart_stamp=; Max-Age=0; Path=/";
  document.cookie = "morbeh_cart_count=; Max-Age=0; Path=/";
  api.current.mockResolvedValue(cart("a"));
  api.products.mockResolvedValue([
    { id: "a", name: "Old A", slug: "old", variants: [] },
    { id: "b", name: "Fresh B", slug: "fresh", variants: [] },
  ]);
});

function assertNotice(t: Dictionary) {
  const alerts = screen.getAllByRole("alert");
  expect(alerts).toHaveLength(1);
  expect(alerts[0]).toHaveTextContent(t.checkout.cartConflict);
  const links = within(alerts[0]!).getAllByRole("link", { name: t.checkout.backToCart });
  expect(links).toHaveLength(1);
  expect(links[0]?.tagName).toBe("A");
  expect(links[0]).toHaveAttribute("href", "/cart");
  expect(links[0]?.closest("[inert]")).toBeNull();
  expect(screen.queryByText(t.cart.checkoutErrorBody)).not.toBeInTheDocument();
}

describe("cart conflict survives refreshed page content", () => {
  it.each(["en", "ar"] as const)("settles then refreshes to empty, %s", async (locale) => {
    expect.hasAssertions();
    request.locale = locale;
    const t = locale === "en" ? en : ar;
    const pending = deferred();
    api.start.mockReturnValueOnce(pending.promise);
    const page = render(await CartPage());
    fireEvent.click(screen.getByRole("button", { name: t.cart.proceedToCheckout }));
    expect(api.start).toHaveBeenCalledTimes(1);
    expect(api.start).toHaveBeenCalledWith("a");
    await act(async () => pending.resolve({ ok: false, reason: "cart-conflict" }));
    assertNotice(t);
    api.current.mockResolvedValue({ status: 200, body: { cart: null } });
    page.rerender(await CartPage());
    expect(screen.getByText(t.cart.emptyTitle)).toBeVisible();
    expect(screen.queryByText("Old A")).not.toBeInTheDocument();
    assertNotice(t);
    expect(api.start).toHaveBeenCalledTimes(1);
    expect(api.push).not.toHaveBeenCalled();
    expect(api.change).not.toHaveBeenCalled();
    expect(api.remove).not.toHaveBeenCalled();
    expect(api.clear).not.toHaveBeenCalled();
  });

  it.each(["en", "ar"] as const)(
    "settles and refreshes to replacement in one batch, %s",
    async (locale) => {
      expect.hasAssertions();
      request.locale = locale;
      const t = locale === "en" ? en : ar;
      const pending = deferred();
      api.start.mockReturnValueOnce(pending.promise);
      const page = render(await CartPage());
      fireEvent.click(screen.getByRole("button", { name: t.cart.proceedToCheckout }));
      expect(api.start).toHaveBeenCalledTimes(1);
      expect(api.start).toHaveBeenCalledWith("a");
      api.current.mockResolvedValue(cart("b"));
      const fresh = await CartPage();
      await act(async () => {
        pending.resolve({ ok: false, reason: "cart-conflict" });
        page.rerender(fresh);
      });
      expect(screen.getByText("Fresh B")).toBeVisible();
      expect(screen.queryByText("Old A")).not.toBeInTheDocument();
      assertNotice(t);
      expect(api.start).toHaveBeenCalledTimes(1);
      expect(api.push).not.toHaveBeenCalled();
      expect(api.change).not.toHaveBeenCalled();
      expect(api.remove).not.toHaveBeenCalled();
      expect(api.clear).not.toHaveBeenCalled();
    },
  );

  it("clears a notice when retrying the same cart, and navigates on success", async () => {
    expect.hasAssertions();
    api.start.mockResolvedValueOnce({ ok: false, reason: "cart-conflict" });
    const next = deferred();
    api.start.mockReturnValueOnce(next.promise);
    render(await CartPage());
    fireEvent.click(screen.getByRole("button", { name: en.cart.proceedToCheckout }));
    await waitFor(() => assertNotice(en));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: en.cart.proceedToCheckout })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: en.cart.proceedToCheckout }));
    expect(api.start).toHaveBeenNthCalledWith(2, "a");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await act(async () => next.resolve({ ok: false, reason: "cart-conflict" }));
    assertNotice(en);
    api.start.mockResolvedValueOnce({ ok: true, checkoutSessionId: "checkout" });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: en.cart.proceedToCheckout })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: en.cart.proceedToCheckout }));
    await waitFor(() => expect(api.push).toHaveBeenCalledWith("/checkout"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(api.start).toHaveBeenCalledTimes(3);
  });

  it("explicitly retries replacement after its conflict notice", async () => {
    expect.hasAssertions();
    api.start
      .mockResolvedValueOnce({ ok: false, reason: "cart-conflict" })
      .mockResolvedValueOnce({ ok: true, checkoutSessionId: "checkout" });
    const page = render(await CartPage());
    fireEvent.click(screen.getByRole("button", { name: en.cart.proceedToCheckout }));
    await waitFor(() => assertNotice(en));
    api.current.mockResolvedValue(cart("b"));
    page.rerender(await CartPage());
    assertNotice(en);
    expect(api.start).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: en.cart.proceedToCheckout }));
    await waitFor(() => expect(api.push).toHaveBeenCalledWith("/checkout"));
    expect(api.start).toHaveBeenNthCalledWith(2, "b");
    expect(api.start).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("retires an old attempt after explicit replacement checkout succeeds", async () => {
    expect.hasAssertions();
    const old = deferred();
    api.start
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ ok: true, checkoutSessionId: "checkout" });
    const page = render(await CartPage());
    fireEvent.click(screen.getByRole("button", { name: en.cart.proceedToCheckout }));
    api.current.mockResolvedValue(cart("b"));
    page.rerender(await CartPage());
    fireEvent.click(screen.getByRole("button", { name: en.cart.proceedToCheckout }));
    await waitFor(() => expect(api.push).toHaveBeenCalledWith("/checkout"));
    expect(api.start).toHaveBeenNthCalledWith(1, "a");
    expect(api.start).toHaveBeenNthCalledWith(2, "b");
    await act(async () => old.resolve({ ok: false, reason: "cart-conflict" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(api.push).toHaveBeenCalledTimes(1);
  });

  it("does not carry an actual conflict into preview or a fresh page mount", async () => {
    expect.hasAssertions();
    api.start.mockResolvedValue({ ok: false, reason: "cart-conflict" });
    const page = render(await CartPage());
    fireEvent.click(screen.getByRole("button", { name: en.cart.proceedToCheckout }));
    await waitFor(() => assertNotice(en));
    request.preview = true;
    page.rerender(await CartPage());
    expect(screen.getByText(en.preview.unavailable)).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    request.preview = false;
    page.rerender(await CartPage());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: en.cart.proceedToCheckout }));
    await waitFor(() => assertNotice(en));
    page.unmount();
    render(await CartPage());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("clears conflict on a different error and on a fresh visit and preview", async () => {
    expect.hasAssertions();
    api.start
      .mockResolvedValueOnce({ ok: false, reason: "cart-conflict" })
      .mockResolvedValueOnce({ ok: false, reason: "network" });
    const page = render(await CartPage());
    fireEvent.click(screen.getByRole("button", { name: en.cart.proceedToCheckout }));
    await waitFor(() => assertNotice(en));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: en.cart.proceedToCheckout })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: en.cart.proceedToCheckout }));
    expect(await screen.findByText(en.cart.checkoutErrorBody)).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    page.unmount();
    const fresh = render(await CartPage());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    request.preview = true;
    fresh.rerender(await CartPage());
    expect(screen.getByText(en.preview.unavailable)).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each(["en", "ar"] as const)(
    "refreshes to replacement before deferred refusal, %s",
    async (locale) => {
      expect.hasAssertions();
      request.locale = locale;
      const t = locale === "en" ? en : ar;
      const pending = deferred();
      api.start.mockReturnValueOnce(pending.promise);
      const page = render(await CartPage());
      fireEvent.click(screen.getByRole("button", { name: t.cart.proceedToCheckout }));
      expect(api.start).toHaveBeenCalledTimes(1);
      expect(api.start).toHaveBeenCalledWith("a");
      api.current.mockResolvedValue(cart("b"));
      page.rerender(await CartPage());
      expect(screen.getByText("Fresh B")).toBeVisible();
      expect(screen.queryByText("Old A")).not.toBeInTheDocument();
      await act(async () => pending.resolve({ ok: false, reason: "cart-conflict" }));
      await waitFor(() => assertNotice(t));
      expect(api.start).toHaveBeenCalledTimes(1);
      expect(api.push).not.toHaveBeenCalled();
      expect(api.change).not.toHaveBeenCalled();
      expect(api.remove).not.toHaveBeenCalled();
      expect(api.clear).not.toHaveBeenCalled();
    },
  );
});
