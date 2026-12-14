import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import {
  CART_COUNT_COOKIE,
  CART_WRITE_STAMP_COOKIE,
  readCartCount,
  readCartWriteStamp,
} from "@/lib/cart-count";
import { clearAttemptKey } from "@/lib/checkout-attempt-key";
import { en } from "@/messages/en";
import type { CheckoutSessionSummary } from "@/lib/runtime-api";

/**
 * `/checkout` through the REAL page and the REAL `CheckoutView` (only the network and the router are
 * doubled): the Back guard (the page echoes the cart write stamp), and the cash-on-delivery rule —
 * a placed COD order goes to its receipt ONLY when its payment initiation succeeded
 * (`paymentInitiated === true`); false or absent keeps the payment-only retry, as every hosted
 * payment does. `checkout/page.test.tsx` (13 tests) is untouched.
 */

const jar = new Map<string, string>();
vi.mock("@/lib/request-locale", () => ({
  getRequestLocale: async () => "en",
  getPreviewToken: async () => null,
}));
vi.mock("next/headers", () => ({
  cookies: () =>
    Promise.resolve({
      get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined),
    }),
}));

const found = vi.hoisted(() => ({ session: null as unknown }));
const getCheckoutSession = vi.hoisted(() =>
  vi.fn(async () =>
    found.session === null ? { status: 404, body: null } : { status: 200, body: found.session },
  ),
);
vi.mock("@/lib/runtime-api", () => ({
  getCheckoutSession,
  getPaymentMethods: vi.fn().mockResolvedValue(["cod", "stripe"]),
  getShippableCountries: vi.fn().mockResolvedValue({ countries: ["EG"], restOfWorld: false }),
  getPublicCheckoutSettings: vi.fn().mockResolvedValue({
    nameMode: "required",
    phoneMode: "required",
    line2Mode: "optional",
    marketingEmailPrompt: "hidden",
    cartLineLimit: null,
    requireLogin: false,
    accountsMode: "optional",
    showAccountLink: true,
  }),
}));
vi.mock("@/lib/customer-session", () => ({
  CUSTOMER_SESSION_COOKIE: "customer",
  resolveCurrentCustomer: vi.fn().mockResolvedValue({ status: "signed-out" }),
}));

const ok = () => Promise.resolve({ ok: true as const, checkoutSessionId: "cs-1" });
const completeCheckout = vi.hoisted(() => vi.fn());
vi.mock("@/app/(store)/checkout/actions", () => ({
  setContactEmail: () => ok(),
  setShippingAddress: () => ok(),
  requestShippingQuote: () =>
    Promise.resolve({
      ok: true,
      checkoutSessionId: "cs-1",
      quotes: [{ method: "rate-standard", name: "Standard shipping", rateAmountMinor: 500 }],
    }),
  selectShipping: () => ok(),
  setBillingAddress: () => ok(),
  selectPayment: () => ok(),
  recalculate: () =>
    Promise.resolve({
      ok: true,
      checkoutSessionId: "cs-1",
      discounts: { order: 0, shipping: 0 },
    }),
  requestTax: () => ok(),
  completeCheckout,
  checkCompletion: () => Promise.resolve({ ok: true, completed: false }),
  initiatePayment: () => Promise.resolve({ ok: true, next: "confirmation" }),
  applyDiscountCode: () => ok(),
  removeDiscountCode: () => ok(),
}));

const router = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn(), redirect: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: router.push, refresh: router.refresh }),
  redirect: (url: string) => {
    router.redirect(url);
    throw new Error(`NEXT_REDIRECT ${url}`);
  },
}));

const { default: CheckoutPage } = await import("./page");

function session(overrides: Partial<CheckoutSessionSummary> = {}): CheckoutSessionSummary {
  return {
    id: "cs-1",
    status: "started",
    currency: "EGP",
    items: [
      {
        productId: "p1",
        title: "Linen Shirt",
        variantTitle: null,
        quantity: 1,
        unitPriceAmountMinor: 12000,
      },
    ],
    totals: null,
    shippingAddress: null,
    billingAddress: null,
    contactEmail: null,
    selectedShippingMethod: null,
    selectedPaymentMethod: null,
    orderRef: null,
    ...overrides,
  };
}

async function renderPage() {
  return render(await CheckoutPage({ searchParams: Promise.resolve({}) }));
}

function clearBrowser(): void {
  document.cookie = `${CART_COUNT_COOKIE}=; Max-Age=0; Path=/`;
  document.cookie = `${CART_WRITE_STAMP_COOKIE}=; Max-Age=0; Path=/`;
}

beforeEach(() => {
  vi.clearAllMocks();
  clearBrowser();
  clearAttemptKey("complete", "cs-1");
  clearAttemptKey("payment", "cs-1");
  jar.clear();
  jar.set("morbeh-storefront-guest-session", "guest-1");
  jar.set("morbeh_checkout_session", "cs-1");
  found.session = session();
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  cleanup();
  clearBrowser();
});

const placed = (overrides: Partial<CheckoutSessionSummary> = {}) =>
  session({ orderRef: "order-1", selectedPaymentMethod: "cod", ...overrides });

describe("/checkout: a placed cash-on-delivery order", () => {
  it("initiated (paymentInitiated true): goes to its receipt and shows no payment panel", async () => {
    expect.hasAssertions();
    found.session = placed({ paymentInitiated: true });

    await expect(renderPage()).rejects.toThrow("NEXT_REDIRECT /checkout/confirmation/cs-1");

    expect(router.redirect).toHaveBeenCalledWith("/checkout/confirmation/cs-1");
  });

  it("not initiated (paymentInitiated false): keeps the payment-only retry", async () => {
    expect.hasAssertions();
    found.session = placed({ paymentInitiated: false });
    await renderPage();

    expect(router.redirect).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: en.checkout.paymentPayNow })).toBeInTheDocument();
    expect(screen.queryByLabelText(en.checkout.contact.label)).toBeNull();
  });

  it("flag absent (an older API): keeps the payment-only retry", async () => {
    expect.hasAssertions();
    found.session = placed();
    await renderPage();

    expect(router.redirect).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: en.checkout.paymentPayNow })).toBeInTheDocument();
  });

  it("a hosted payment keeps its retry even when an intent exists", async () => {
    expect.hasAssertions();
    found.session = placed({ selectedPaymentMethod: "stripe", paymentInitiated: true });
    await renderPage();

    expect(router.redirect).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: en.checkout.paymentPayNow })).toBeInTheDocument();
  });

  it("an order not placed yet is the editable form, whatever the flag says", async () => {
    expect.hasAssertions();
    found.session = session({ selectedPaymentMethod: "cod", paymentInitiated: true });
    await renderPage();

    expect(router.redirect).not.toHaveBeenCalled();
    expect(screen.getByLabelText(en.checkout.contact.label)).toBeInTheDocument();
  });

  it("a missing or foreign checkout is the same recoverable panel, never a redirect", async () => {
    expect.hasAssertions();
    found.session = null;
    await renderPage();

    expect(router.redirect).not.toHaveBeenCalled();
    expect(screen.getByText(en.checkout.ownershipErrorTitle)).toBeInTheDocument();
  });
});

describe("/checkout: Back after an order (the page echoes the cart write stamp)", () => {
  it("rendered under stamp 1 while the browser is at 2: refreshes once, the form is inert", async () => {
    expect.hasAssertions();
    jar.set(CART_WRITE_STAMP_COOKIE, "1");
    document.cookie = `${CART_WRITE_STAMP_COOKIE}=2; Path=/`;
    await renderPage();

    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole("button", { name: /Complete order|Pay now/ }).closest("[inert]"),
    ).not.toBeNull();
  });

  it("rendered under the browser's own stamp: live, no refresh", async () => {
    expect.hasAssertions();
    jar.set(CART_WRITE_STAMP_COOKIE, "2");
    document.cookie = `${CART_WRITE_STAMP_COOKIE}=2; Path=/`;
    await renderPage();

    expect(router.refresh).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: /Complete order|Pay now/ }).closest("[inert]"),
    ).toBeNull();
  });

  it("null-count completion raises the stamp; Back to the cached render is inert and refreshes", async () => {
    expect.hasAssertions();
    completeCheckout.mockResolvedValue({ ok: true, checkoutSessionId: "cs-1", cartCount: null });
    document.cookie = `${CART_COUNT_COOKIE}=3; Path=/`;
    jar.set(CART_WRITE_STAMP_COOKIE, "1");
    document.cookie = `${CART_WRITE_STAMP_COOKIE}=1; Path=/`;
    const first = await renderPage();

    fireEvent.change(screen.getByLabelText(en.checkout.contact.label), {
      target: { value: "guest@example.com" },
    });
    for (const [label, value] of [
      [en.checkout.address.name, "Mona Ali"],
      [en.checkout.address.line1, "1 Main St"],
      [en.checkout.address.city, "Cairo"],
      [en.checkout.address.phone, "01012345678"],
      [en.checkout.address.governorate, "EG-C"],
    ] as const) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    fireEvent.click(screen.getByRole("button", { name: /Complete order|Pay now/ }));
    await waitFor(() => expect(router.push).toHaveBeenCalled());
    expect(readCartCount(document.cookie)).toBe(3);
    expect(readCartWriteStamp(document.cookie)).toBeGreaterThan(1);
    first.unmount();
    router.refresh.mockClear();

    // Back: the same payload as before the order (the page still echoes stamp 1).
    await renderPage();

    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole("button", { name: /Complete order|Pay now/ }).closest("[inert]"),
    ).not.toBeNull();
  });
});
