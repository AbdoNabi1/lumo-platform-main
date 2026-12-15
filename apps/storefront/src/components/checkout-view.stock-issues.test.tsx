import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { en } from "@/messages/en";
import { ar } from "@/messages/ar";
import { clearAttemptKey } from "@/lib/checkout-attempt-key";
import { formatNumber } from "@/lib/format";
import type { CheckoutSessionSummary } from "@/lib/runtime-api";

const api = vi.hoisted(() => ({
  complete: vi.fn(),
  payment: vi.fn(),
  billing: vi.fn(),
  selectPayment: vi.fn(),
  tax: vi.fn(),
  recalculate: vi.fn(),
  quote: vi.fn(),
  start: vi.fn(),
  current: vi.fn(),
  items: vi.fn(),
}));
vi.mock("@/lib/runtime-api", () => ({
  completeCheckout: api.complete,
  initiateCheckoutPayment: api.payment,
  setCheckoutBillingAddress: api.billing,
  selectCheckoutPayment: api.selectPayment,
  requestCheckoutTax: api.tax,
  recalculateCheckout: api.recalculate,
  requestCheckoutShippingQuote: api.quote,
  startCheckout: api.start,
  getCurrentCart: api.current,
  loadCheckoutItems: api.items,
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "morbeh-storefront-guest-session" ? { value: "guest" } : undefined,
    set: vi.fn(),
  }),
  headers: async () => ({ get: () => null }),
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/tracking-snapshot", () => ({ readTrackingSnapshot: async () => undefined }));
vi.mock("@/lib/cart-count-server", () => ({ currentCartCount: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }) }));

const { CheckoutView } = await import("./checkout-view");
const ID = "00000000-0000-4000-8000-000000000001";
const session: CheckoutSessionSummary = {
  id: ID,
  status: "started",
  currency: "EGP",
  orderRef: null,
  totals: null,
  contactEmail: "guest@example.com",
  selectedShippingMethod: "standard",
  selectedPaymentMethod: null,
  billingAddress: null,
  shippingAddress: {
    name: "Mona",
    phone: "01012345678",
    line1: "1 Main",
    city: "Cairo",
    postalCode: "",
    country: "EG",
    province: "EG-C",
  },
  items: [
    {
      productId: "product-secret",
      variantId: "size-s-secret",
      title: "قميص Linen",
      variantTitle: "Small",
      quantity: 3,
      unitPriceAmountMinor: 100,
    },
    {
      productId: "product-secret",
      variantId: "size-l-secret",
      title: "قميص Linen",
      variantTitle: "Large",
      quantity: 3,
      unitPriceAmountMinor: 100,
    },
  ],
};
const lines = [
  {
    productId: "product-secret",
    variantId: "size-l-secret",
    title: "قميص Linen",
    requested: 3,
    available: 0,
  },
  {
    productId: "product-secret",
    variantId: "size-s-secret",
    title: null,
    requested: 3,
    available: 2,
  },
  { productId: "other-secret", variantId: null, title: " ", requested: 2, available: 1 },
];
function mount(locale: "en" | "ar" = "en", value = session) {
  const t = locale === "en" ? en : ar;
  render(
    <CheckoutView
      session={value}
      t={t}
      locale={locale}
      paymentMethods={["cod"]}
      shippableCountries={{ countries: ["EG"], restOfWorld: false }}
    />,
  );
  return t;
}
async function submit(t: typeof en | typeof ar) {
  await screen.findByRole("radio", { name: /Standard/ });
  fireEvent.click(screen.getByRole("button", { name: t.checkout.completeOrder }));
  await waitFor(() => expect(api.complete).toHaveBeenCalled());
  return await screen.findByRole("alert");
}
beforeEach(() => {
  cleanup();
  vi.resetAllMocks();
  clearAttemptKey("complete", ID);
  clearAttemptKey("payment", ID);
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  for (const mock of [api.billing, api.selectPayment, api.tax])
    mock.mockResolvedValue({ status: 200, body: {} });
  api.recalculate.mockResolvedValue({
    status: 200,
    body: { totals: { discountMinor: 0, shippingDiscountMinor: 0 } },
  });
  api.quote.mockResolvedValue({
    status: 200,
    body: { quotes: [{ method: "standard", name: "Standard", rateAmountMinor: 0 }] },
  });
});

describe("real checkout action stock compatibility", () => {
  it.each(["en", "ar"] as const)(
    "renders variant shortages and localized numbers in %s",
    async (locale) => {
      api.complete.mockResolvedValue({ status: 409, body: { code: "OUT_OF_STOCK", lines } });
      const t = mount(locale);
      const banner = await submit(t);
      expect(banner).toHaveTextContent("Large");
      expect(banner).toHaveTextContent("Small");
      expect(banner).toHaveTextContent(t.cart.productUnavailable);
      const rows = within(banner).getAllByRole("listitem");
      expect(rows[0]).toHaveTextContent("Large");
      expect(rows[0]).toHaveTextContent(locale === "ar" ? "نفدت الكمية" : "sold out");
      expect(rows[1]).toHaveTextContent("Small");
      expect(rows[1]).toHaveTextContent(formatNumber(locale, 2));
      expect(rows[1]?.querySelectorAll("bdi").length).toBeGreaterThan(0);
      expect(banner.textContent).not.toContain("secret");
      expect(within(banner).getByRole("link")).toHaveAttribute("href", "/cart");
      expect(api.payment).not.toHaveBeenCalled();
    },
  );
  it("degrades the old prefix-only API and replaces prior details on retry", async () => {
    api.complete
      .mockResolvedValueOnce({ status: 409, body: { code: "OUT_OF_STOCK", lines } })
      .mockResolvedValueOnce({
        status: 409,
        body: { code: "BUSINESS_RULE", message: "OUT_OF_STOCK: old" },
      });
    const t = mount();
    const banner = await submit(t);
    expect(banner).toHaveTextContent("Large");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: t.checkout.completeOrder })).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: t.checkout.completeOrder }));
    await waitFor(() => expect(api.complete).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(t.checkout.outOfStock));
    expect(screen.getByRole("alert")).not.toHaveTextContent("Large");
  });
  it("shows a fresh cart link for a changed cart", async () => {
    api.complete.mockResolvedValue({ status: 409, body: { code: "CART_CHANGED" } });
    const t = mount();
    const banner = await submit(t);
    expect(within(banner).getByRole("link")).toHaveAttribute("href", "/cart");
    expect(api.payment).not.toHaveBeenCalled();
  });
  it("does not retain stock details on an unrelated retry", async () => {
    api.complete
      .mockResolvedValueOnce({ status: 409, body: { code: "OUT_OF_STOCK", lines } })
      .mockResolvedValueOnce({ status: 500, body: null });
    const t = mount();
    expect(await submit(t)).toHaveTextContent("Large");
    await waitFor(() =>
      expect(screen.getByRole("button", { name: t.checkout.completeOrder })).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: t.checkout.completeOrder }));
    await waitFor(() => expect(api.complete).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(t.checkout.networkErrorBody),
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("Large");
    expect(within(screen.getByRole("alert")).queryByRole("link")).not.toBeInTheDocument();
  });
  it("keeps invoice stock failures non-editable even when details are returned", async () => {
    api.complete.mockResolvedValue({ status: 409, body: { code: "OUT_OF_STOCK", lines } });
    const t = mount("en", { ...session, draftInvoice: { draftNumber: "D3" } });
    fireEvent.click(screen.getByRole("button", { name: t.checkout.completeOrder }));
    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent(t.checkout.invoiceOutOfStock);
    expect(within(banner).queryByRole("link")).not.toBeInTheDocument();
    expect(banner).not.toHaveTextContent("Large");
    expect(api.payment).not.toHaveBeenCalled();
  });
});
