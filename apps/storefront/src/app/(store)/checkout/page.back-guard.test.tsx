import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
const initiatePayment = vi.hoisted(() => vi.fn());
const preparation = vi.hoisted(() => ({
  setContactEmail: vi.fn(),
  setShippingAddress: vi.fn(),
  requestShippingQuote: vi.fn(),
  selectShipping: vi.fn(),
  setBillingAddress: vi.fn(),
  selectPayment: vi.fn(),
  recalculate: vi.fn(),
  requestTax: vi.fn(),
}));
vi.mock("@/app/(store)/checkout/actions", () => ({
  setContactEmail: (...args: unknown[]) => {
    preparation.setContactEmail(...args);
    return ok();
  },
  setShippingAddress: (...args: unknown[]) => {
    preparation.setShippingAddress(...args);
    return ok();
  },
  requestShippingQuote: (...args: unknown[]) => {
    preparation.requestShippingQuote(...args);
    return Promise.resolve({
      ok: true,
      checkoutSessionId: "cs-1",
      quotes: [{ method: "rate-standard", name: "Standard shipping", rateAmountMinor: 500 }],
    });
  },
  selectShipping: (...args: unknown[]) => {
    preparation.selectShipping(...args);
    return ok();
  },
  setBillingAddress: (...args: unknown[]) => {
    preparation.setBillingAddress(...args);
    return ok();
  },
  selectPayment: (...args: unknown[]) => {
    preparation.selectPayment(...args);
    return ok();
  },
  recalculate: (...args: unknown[]) => {
    preparation.recalculate(...args);
    return Promise.resolve({
      ok: true,
      checkoutSessionId: "cs-1",
      discounts: { order: 0, shipping: 0 },
    });
  },
  requestTax: (...args: unknown[]) => {
    preparation.requestTax(...args);
    return ok();
  },
  completeCheckout,
  checkCompletion: () => Promise.resolve({ ok: true, completed: false }),
  initiatePayment,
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
  initiatePayment.mockReset().mockResolvedValue({ ok: true, next: "confirmation" });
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

function fillCheckout() {
  fireEvent.change(screen.getByLabelText(en.checkout.contact.label), {
    target: { value: "guest@example.com" },
  });
  for (const [label, value] of [
    [en.checkout.address.name, "Mona Ali"],
    [en.checkout.address.line1, "1 Main St"],
    [en.checkout.address.city, "Cairo"],
    [en.checkout.address.phone, "01012345678"],
    [en.checkout.address.governorate, "EG-C"],
  ] as const)
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

const prepCounts = () => Object.values(preparation).map((spy) => spy.mock.calls.length);

const placed = (overrides: Partial<CheckoutSessionSummary> = {}) =>
  session({ orderRef: "order-1", selectedPaymentMethod: "cod", ...overrides });

describe("/checkout: a placed cash-on-delivery order", () => {
  it.each(["false", "absent"] as const)(
    "COD network failure, reload and retry (%s)",
    async (flag) => {
      let resolvePayment!: (value: { ok: false; reason: "network" }) => void;
      const pending = new Promise<{ ok: false; reason: "network" }>((resolve) => {
        resolvePayment = resolve;
      });
      initiatePayment
        .mockImplementationOnce(() => pending)
        .mockResolvedValueOnce({ ok: true, next: "confirmation" });
      completeCheckout.mockResolvedValue({ ok: true, checkoutSessionId: "cs-1", cartCount: null });
      jar.set(CART_WRITE_STAMP_COOKIE, "1");
      document.cookie = `${CART_WRITE_STAMP_COOKIE}=1; Path=/`;
      const first = await renderPage();
      fillCheckout();
      fireEvent.click(screen.getByRole("button", { name: /Complete order|Pay now/ }));
      await waitFor(() => expect(initiatePayment).toHaveBeenCalledTimes(1));
      expect(completeCheckout).toHaveBeenCalledTimes(1);
      expect(router.push).not.toHaveBeenCalled();
      const [id, key] = initiatePayment.mock.calls[0]!;
      expect(id).toBe("cs-1");
      expect(key).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      await act(async () => resolvePayment({ ok: false, reason: "network" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.paymentOpenError);
      expect(router.push).not.toHaveBeenCalled();
      expect(window.sessionStorage.getItem("morbeh.checkout.payment-attempt.cs-1")).toBe(key);
      first.unmount();
      jar.set(CART_WRITE_STAMP_COOKIE, String(readCartWriteStamp(document.cookie)));
      found.session = flag === "false" ? placed({ paymentInitiated: false }) : placed();
      await renderPage();
      expect(router.redirect).not.toHaveBeenCalled();
      const before = prepCounts();
      fireEvent.click(screen.getByRole("button", { name: en.checkout.paymentPayNow }));
      await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1));
      expect(router.push).toHaveBeenCalledWith("/checkout/confirmation/cs-1");
      expect(initiatePayment).toHaveBeenCalledTimes(2);
      expect(initiatePayment.mock.calls[1]).toEqual([id, key]);
      expect(completeCheckout).toHaveBeenCalledTimes(1);
      expect(prepCounts()).toEqual(before);
    },
  );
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
  it("persisted pageshow on a fresh mounted page blocks stale submission until fresh placed output", async () => {
    completeCheckout.mockResolvedValue({ ok: true, checkoutSessionId: "cs-1", cartCount: null });
    document.cookie = `${CART_COUNT_COOKIE}=3; Path=/`;
    document.cookie = `${CART_WRITE_STAMP_COOKIE}=1; Path=/`;
    jar.set(CART_WRITE_STAMP_COOKIE, "1");
    const view = await renderPage();
    expect(router.refresh).not.toHaveBeenCalled();
    fillCheckout();
    fireEvent.click(screen.getByRole("button", { name: /Complete order|Pay now/ }));
    await waitFor(() => expect(router.push).toHaveBeenCalledTimes(1));
    expect(readCartCount(document.cookie)).toBe(3);
    expect(readCartWriteStamp(document.cookie)).toBeGreaterThan(1);
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    const wrapper = document.body.querySelector("[inert]");
    expect(wrapper).not.toBeNull();
    expect(wrapper).toHaveAttribute("aria-busy", "true");
    expect(router.refresh).toHaveBeenCalledTimes(1);
    const before = prepCounts();
    act(() => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
    });
    fireEvent.click(screen.getByRole("button", { name: /Complete order|Pay now/ }));
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(completeCheckout).toHaveBeenCalledTimes(1);
    expect(initiatePayment).toHaveBeenCalledTimes(1);
    expect(prepCounts()).toEqual(before);
    jar.set(CART_WRITE_STAMP_COOKIE, String(readCartWriteStamp(document.cookie)));
    found.session = placed({ paymentInitiated: false });
    view.rerender(await CheckoutPage({ searchParams: Promise.resolve({}) }));
    await waitFor(() => expect(document.body.querySelector("[inert]")).toBeNull());
    expect(document.body.querySelector('[aria-busy="true"]')).toBeNull();
    expect(screen.getByRole("button", { name: en.checkout.paymentPayNow })).toBeInTheDocument();
    expect(completeCheckout).toHaveBeenCalledTimes(1);
  });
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
