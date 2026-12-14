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
import type {
  CheckoutActionResult,
  CompleteCheckoutResult,
  CompletionStatusResult,
  PaymentInitiationResult,
  RecalculateActionResult,
  ShippingQuoteActionResult,
} from "@/app/(store)/checkout/actions";
import { CheckoutView } from "./checkout-view";

/**
 * Back from the thank-you page (D2/D26, A7): `/checkout` is restored from Next's cache as it was
 * rendered BEFORE the order. The page echoes the cart write stamp it was rendered under; placing the
 * order raises the stamp (a numeric count through `setCartCountClient`, an unreadable one through
 * `markCartWritten` alone), so a restored form sees a newer stamp, goes inert and refreshes.
 */

const completeCheckout = vi.fn<(id: string, key: string) => Promise<CompleteCheckoutResult>>();
const initiatePayment = vi.fn<(id: string, key: string) => Promise<PaymentInitiationResult>>();
const contact = vi.fn();
const quote = vi.fn();
const selectShippingSpy = vi.fn();
const billingSpy = vi.fn();
const ok = (): Promise<CheckoutActionResult> =>
  Promise.resolve({ ok: true, checkoutSessionId: "checkout-1" });
vi.mock("@/app/(store)/checkout/actions", () => ({
  setContactEmail: (...args: unknown[]) => contact(...args) ?? ok(),
  setShippingAddress: () => ok(),
  requestShippingQuote: (...args: unknown[]): Promise<ShippingQuoteActionResult> => {
    quote(...args);
    return Promise.resolve({
      ok: true,
      checkoutSessionId: "checkout-1",
      quotes: [{ method: "rate-standard", name: "Standard shipping", rateAmountMinor: 500 }],
    });
  },
  selectShipping: (...args: unknown[]) => {
    selectShippingSpy(...args);
    return ok();
  },
  setBillingAddress: (...args: unknown[]) => {
    billingSpy(...args);
    return ok();
  },
  selectPayment: () => ok(),
  recalculate: (): Promise<RecalculateActionResult> =>
    Promise.resolve({
      ok: true,
      checkoutSessionId: "checkout-1",
      discounts: { order: 0, shipping: 0 },
    }),
  requestTax: () => ok(),
  completeCheckout: (id: string, key: string) => completeCheckout(id, key),
  checkCompletion: (): Promise<CompletionStatusResult> =>
    Promise.resolve({ ok: true, completed: false }),
  initiatePayment: (id: string, key: string) => initiatePayment(id, key),
  applyDiscountCode: () => ok(),
  removeDiscountCode: () => ok(),
}));

const push = vi.fn();
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh }) }));

function session(overrides: Partial<CheckoutSessionSummary> = {}): CheckoutSessionSummary {
  return {
    id: "checkout-1",
    status: "started",
    currency: "EGP",
    items: [
      {
        productId: "p1",
        title: "Linen Shirt",
        variantTitle: "L",
        quantity: 2,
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

function view(
  props: {
    session?: CheckoutSessionSummary;
    renderedStamp?: number;
    accountEmail?: string | null;
  } = {},
) {
  return (
    <CheckoutView
      session={props.session ?? session()}
      t={en}
      locale="en"
      accountEmail={props.accountEmail ?? null}
      paymentMethods={["cod", "stripe"]}
      shippableCountries={{ countries: ["EG"], restOfWorld: false }}
      {...(props.renderedStamp === undefined ? {} : { renderedStamp: props.renderedStamp })}
    />
  );
}

function setCookies(count: number | null, stamp: number | null): void {
  if (count !== null) document.cookie = `${CART_COUNT_COOKIE}=${count}; Path=/`;
  if (stamp !== null) document.cookie = `${CART_WRITE_STAMP_COOKIE}=${stamp}; Path=/`;
}
function clearCookies(): void {
  document.cookie = `${CART_COUNT_COOKIE}=; Max-Age=0; Path=/`;
  document.cookie = `${CART_WRITE_STAMP_COOKIE}=; Max-Age=0; Path=/`;
}

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const type = (label: string, value: string): void => {
  fireEvent.change(field(label), { target: { value } });
};
function fillEverything(): void {
  type(en.checkout.contact.label, "guest@example.com");
  type(en.checkout.address.name, "Mona Ali");
  type(en.checkout.address.line1, "1 Main St");
  type(en.checkout.address.city, "Cairo");
  type(en.checkout.address.phone, "01012345678");
  type(en.checkout.address.governorate, "EG-C");
}
const submit = () => screen.getByRole("button", { name: /Complete order|Pay now/ });

beforeEach(() => {
  vi.clearAllMocks();
  clearCookies();
  clearAttemptKey("complete", "checkout-1");
  clearAttemptKey("payment", "checkout-1");
  window.HTMLElement.prototype.scrollIntoView = vi.fn();
  initiatePayment.mockResolvedValue({ ok: true, next: "confirmation" });
});
afterEach(() => {
  cleanup();
  clearCookies();
});

describe("CheckoutView: session identity", () => {
  it("replaces checkout A's draft with B's data but keeps same-session edits", () => {
    setCookies(0, 1);
    const a = session({ id: "checkout-a", contactEmail: "old@example.test" });
    const b = session({ id: "checkout-b", contactEmail: "new@example.test" });
    const page = render(view({ renderedStamp: 1, session: a }));
    type(en.checkout.contact.label, "draft@example.test");
    page.rerender(view({ renderedStamp: 1, session: { ...a } }));
    expect(field(en.checkout.contact.label)).toHaveValue("draft@example.test");
    setCookies(null, 2);
    page.rerender(view({ renderedStamp: 2, session: b }));
    expect(field(en.checkout.contact.label)).toHaveValue("new@example.test");
  });
});

describe("CheckoutView: the stale-render guard (renderedStamp)", () => {
  it("never writes account contact while stale, then applies it to the refreshed session", async () => {
    setCookies(0, 2);
    const page = render(view({ renderedStamp: 1, accountEmail: "account@example.test" }));
    expect(contact).not.toHaveBeenCalled();
    page.rerender(
      view({
        renderedStamp: 2,
        accountEmail: "account@example.test",
        session: session({ id: "checkout-b" }),
      }),
    );
    await waitFor(() => expect(contact).toHaveBeenCalledWith("checkout-b", "account@example.test"));
    expect(contact).toHaveBeenCalledTimes(1);
  });

  it("does not dispatch an initial quote after the checkout unmounts", async () => {
    setCookies(0, 1);
    const saved = session({
      shippingAddress: {
        name: "Mona",
        phone: "01012345678",
        line1: "1 Main",
        line2: "",
        city: "Cairo",
        postalCode: "",
        country: "EG",
        province: "EG-C",
      },
    });
    const page = render(view({ renderedStamp: 1, session: saved }));
    page.unmount();
    await Promise.resolve();
    await Promise.resolve();
    expect(quote).not.toHaveBeenCalled();
    expect(selectShippingSpy).not.toHaveBeenCalled();
  });

  it("holds saved-address quotes until the same session is refreshed", async () => {
    setCookies(0, 2);
    const saved = session({
      shippingAddress: {
        name: "Mona",
        phone: "01012345678",
        line1: "1 Main",
        line2: "",
        city: "Cairo",
        postalCode: "",
        country: "EG",
        province: "EG-C",
      },
    });
    const page = render(view({ renderedStamp: 1, session: saved }));
    await Promise.resolve();
    expect(quote).not.toHaveBeenCalled();
    page.rerender(view({ renderedStamp: 2, session: saved }));
    await waitFor(() => expect(quote).toHaveBeenCalledTimes(1));
    expect(quote).toHaveBeenCalledWith("checkout-1");
  });

  it("rendered at stamp 1 with the cookie at 2: refreshes once and the form is inert and busy meanwhile", () => {
    expect.hasAssertions();
    setCookies(0, 2);
    render(view({ renderedStamp: 1 }));

    expect(refresh).toHaveBeenCalledTimes(1);
    const guarded = submit().closest("[inert]");
    expect(guarded).not.toBeNull();
    expect(guarded).toHaveAttribute("aria-busy", "true");
  });

  it("equal stamps: no refresh and the form is live", () => {
    expect.hasAssertions();
    setCookies(0, 2);
    render(view({ renderedStamp: 2 }));

    expect(refresh).not.toHaveBeenCalled();
    expect(submit().closest("[inert]")).toBeNull();
  });

  it("a pageshow refreshes again only for a newer stamp, never twice for the same one", () => {
    expect.hasAssertions();
    setCookies(0, 2);
    render(view({ renderedStamp: 1 }));
    expect(refresh).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event("pageshow"));
    expect(refresh).toHaveBeenCalledTimes(1);

    setCookies(null, 3);
    window.dispatchEvent(new Event("pageshow"));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("with no renderedStamp nothing is guarded: no refresh, no inert (every other caller)", () => {
    expect.hasAssertions();
    setCookies(0, 9);
    render(view());

    expect(refresh).not.toHaveBeenCalled();
    expect(submit().closest("[inert]")).toBeNull();
  });

  it("stops preparation when contact resolves after the stamp changes", async () => {
    setCookies(0, 1);
    completeCheckout.mockResolvedValue({ ok: false, reason: "network" });
    let resolveContact!: (value: CheckoutActionResult) => void;
    contact.mockReturnValueOnce(
      new Promise<CheckoutActionResult>((resolve) => {
        resolveContact = resolve;
      }),
    );
    render(view({ renderedStamp: 1 }));
    fillEverything();
    fireEvent.click(submit());
    await waitFor(() => expect(contact).toHaveBeenCalledTimes(1));
    setCookies(null, 2);
    await act(async () => {
      resolveContact({ ok: true, checkoutSessionId: "checkout-1" });
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(billingSpy).not.toHaveBeenCalled();
    expect(completeCheckout).not.toHaveBeenCalled();
  });

  it("does not submit when the stamp changes before the click", async () => {
    setCookies(0, 1);
    render(view({ renderedStamp: 1 }));
    fillEverything();
    setCookies(null, 2);
    fireEvent.click(submit());
    await Promise.resolve();
    expect(contact).not.toHaveBeenCalled();
    expect(completeCheckout).not.toHaveBeenCalled();
  });

  it("does not initiate payment when the stamp changes before a placed-panel click", async () => {
    setCookies(0, 1);
    render(view({ renderedStamp: 1, session: session({ orderRef: "order-1" }) }));
    setCookies(null, 2);
    fireEvent.click(screen.getByRole("button", { name: en.checkout.paymentPayNow }));
    await Promise.resolve();
    expect(initiatePayment).not.toHaveBeenCalled();
  });

  it("a placed order shows only the payment panel, never the form, and is inert while stale", () => {
    expect.hasAssertions();
    setCookies(0, 2);
    render(view({ renderedStamp: 1, session: session({ orderRef: "order-1" }) }));

    expect(screen.queryByLabelText(en.checkout.contact.label)).toBeNull();
    const pay = screen.getByRole("button", { name: en.checkout.paymentPayNow });
    expect(pay.closest("[inert]")).not.toBeNull();
  });

  it("once the fresh render arrives (the placed order, the new stamp) the page is live again", () => {
    expect.hasAssertions();
    setCookies(0, 2);
    const { rerender } = render(view({ renderedStamp: 1 }));
    expect(submit().closest("[inert]")).not.toBeNull();

    rerender(view({ renderedStamp: 2, session: session({ orderRef: "order-1" }) }));

    expect(screen.queryByLabelText(en.checkout.contact.label)).toBeNull();
    expect(
      screen.getByRole("button", { name: en.checkout.paymentPayNow }).closest("[inert]"),
    ).toBeNull();
  });
});

describe("CheckoutView: placing the order raises the stamp (A7)", () => {
  it("a numeric count (0) is written with the stamp raised above the rendered one", async () => {
    expect.hasAssertions();
    setCookies(3, 1);
    completeCheckout.mockResolvedValue({ ok: true, checkoutSessionId: "checkout-1", cartCount: 0 });
    render(view({ renderedStamp: 1 }));
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"));
    expect(readCartCount(document.cookie)).toBe(0);
    expect(readCartWriteStamp(document.cookie)).toBeGreaterThan(1);
  });

  it("an unreadable count (null) raises the stamp ALONE: the count cookie is untouched, never a guessed 0", async () => {
    expect.hasAssertions();
    setCookies(3, 1);
    completeCheckout.mockResolvedValue({
      ok: true,
      checkoutSessionId: "checkout-1",
      cartCount: null,
    });
    render(view({ renderedStamp: 1 }));
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"));
    expect(readCartCount(document.cookie)).toBe(3);
    expect(readCartWriteStamp(document.cookie)).toBeGreaterThan(1);
  });

  it("a completion that reports no count at all raises the stamp too", async () => {
    expect.hasAssertions();
    setCookies(3, 1);
    completeCheckout.mockResolvedValue({ ok: true, checkoutSessionId: "checkout-1" });
    render(view({ renderedStamp: 1 }));
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(push).toHaveBeenCalled());
    expect(readCartCount(document.cookie)).toBe(3);
    expect(readCartWriteStamp(document.cookie)).toBeGreaterThan(1);
  });

  it("null-count completion, then Back to the cached form: inert and refreshing until the placed state arrives", async () => {
    expect.hasAssertions();
    setCookies(3, 1);
    completeCheckout.mockResolvedValue({
      ok: true,
      checkoutSessionId: "checkout-1",
      cartCount: null,
    });
    const first = render(view({ renderedStamp: 1 }));
    fillEverything();
    fireEvent.click(submit());
    await waitFor(() => expect(push).toHaveBeenCalled());
    first.unmount();
    refresh.mockClear();

    // Back: Next hands the page back as it was rendered before the order (stamp 1, an editable form).
    const back = render(view({ renderedStamp: 1 }));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(submit().closest("[inert]")).not.toBeNull();

    // The refresh answers: the placed order, rendered under the newer stamp.
    back.rerender(
      view({
        renderedStamp: readCartWriteStamp(document.cookie),
        session: session({ orderRef: "order-1" }),
      }),
    );
    expect(screen.queryByLabelText(en.checkout.contact.label)).toBeNull();
    expect(
      screen.getByRole("button", { name: en.checkout.paymentPayNow }).closest("[inert]"),
    ).toBeNull();
  });
});
