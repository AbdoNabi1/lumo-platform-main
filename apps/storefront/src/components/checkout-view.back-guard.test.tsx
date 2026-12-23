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
const addressSpy = vi.fn();
const taxSpy = vi.fn();
const paymentSpy = vi.fn();
const recalculateSpy = vi.fn();
const applyDiscount = vi.fn();
const removeDiscount = vi.fn();
const ok = (): Promise<CheckoutActionResult> =>
  Promise.resolve({ ok: true, checkoutSessionId: "checkout-1" });
vi.mock("@/app/(store)/checkout/actions", () => ({
  setContactEmail: (...args: unknown[]) => contact(...args) ?? ok(),
  setShippingAddress: (...args: unknown[]) => addressSpy(...args) ?? ok(),
  requestShippingQuote: (...args: unknown[]): Promise<ShippingQuoteActionResult> => {
    return (
      quote(...args) ??
      Promise.resolve({
        ok: true,
        checkoutSessionId: "checkout-1",
        quotes: [{ method: "rate-standard", name: "Standard shipping", rateAmountMinor: 500 }],
      })
    );
  },
  selectShipping: (...args: unknown[]) => selectShippingSpy(...args) ?? ok(),
  setBillingAddress: (...args: unknown[]) => billingSpy(...args) ?? ok(),
  selectPayment: (...args: unknown[]) => paymentSpy(...args) ?? ok(),
  recalculate: (): Promise<RecalculateActionResult> =>
    recalculateSpy() ??
    Promise.resolve({
      ok: true,
      checkoutSessionId: "checkout-1",
      discounts: { order: 0, shipping: 0 },
    }),
  requestTax: (...args: unknown[]) => taxSpy(...args) ?? ok(),
  completeCheckout: (id: string, key: string) => completeCheckout(id, key),
  checkCompletion: (): Promise<CompletionStatusResult> =>
    Promise.resolve({ ok: true, completed: false }),
  initiatePayment: (id: string, key: string) => initiatePayment(id, key),
  applyDiscountCode: (...args: unknown[]) => applyDiscount(...args) ?? ok(),
  removeDiscountCode: (...args: unknown[]) => removeDiscount(...args) ?? ok(),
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

describe("CheckoutView: discount freshness", () => {
  it.each(["apply", "remove"])(
    "heals a refused stale discount %s without pageshow",
    async (action) => {
      setCookies(0, 1);
      const saved = session({
        discount: { codes: [{ code: "SAVE", applicable: true, reason: null }], applied: [] },
      });
      const page = render(view({ renderedStamp: 1, session: saved }));
      const input = screen.getAllByLabelText(en.checkout.discount.label)[0]!;
      fireEvent.change(input, { target: { value: "NEW" } });
      const button =
        action === "apply"
          ? screen.getAllByRole("button", { name: en.checkout.discount.apply })[0]!
          : screen.getAllByRole("button", {
              name: en.checkout.discount.removeLabel.replace("{code}", "SAVE"),
            })[0]!;
      setCookies(null, 2);
      fireEvent.click(button);
      fireEvent.click(button);
      expect(applyDiscount).not.toHaveBeenCalled();
      expect(removeDiscount).not.toHaveBeenCalled();
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(button.closest("[inert]")).toHaveAttribute("aria-busy", "true");
      page.rerender(view({ renderedStamp: 2, session: saved }));
      expect(button.closest("[inert]")).toBeNull();
      expect(applyDiscount).not.toHaveBeenCalled();
      expect(removeDiscount).not.toHaveBeenCalled();
      fireEvent.click(button);
      await waitFor(() =>
        expect(action === "apply" ? applyDiscount : removeDiscount).toHaveBeenCalledTimes(1),
      );
    },
  );

  it("ignores a delayed apply after a newer same-session render", async () => {
    setCookies(0, 1);
    let resolveApply!: (value: CheckoutActionResult) => void;
    applyDiscount.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveApply = resolve;
      }),
    );
    const page = render(view({ renderedStamp: 1 }));
    const input = screen.getAllByLabelText(en.checkout.discount.label)[0]!;
    fireEvent.change(input, { target: { value: "OLD" } });
    fireEvent.click(screen.getAllByRole("button", { name: en.checkout.discount.apply })[0]!);
    expect(applyDiscount).toHaveBeenCalledWith("checkout-1", "OLD");
    setCookies(null, 2);
    page.rerender(view({ renderedStamp: 2 }));
    fireEvent.change(input, { target: { value: "NEW" } });
    await act(async () => {
      resolveApply({ ok: true, checkoutSessionId: "checkout-1" });
    });
    expect(input).toHaveValue("NEW");
    expect(refresh).not.toHaveBeenCalled();
    expect(input.closest("[inert]")).toBeNull();
  });

  it.each(["apply", "remove"])("ignores stale %s failures after refresh", async (action) => {
    setCookies(0, 1);
    let resolveAction!: (value: unknown) => void;
    const deferred = new Promise((resolve) => {
      resolveAction = resolve;
    });
    if (action === "apply") applyDiscount.mockReturnValueOnce(deferred);
    else removeDiscount.mockReturnValueOnce(deferred);
    const saved = session({
      discount: { codes: [{ code: "SAVE", applicable: true, reason: null }], applied: [] },
    });
    const page = render(view({ renderedStamp: 1, session: saved }));
    const input = screen.getAllByLabelText(en.checkout.discount.label)[0]!;
    if (action === "apply") {
      fireEvent.change(input, { target: { value: "OLD" } });
      fireEvent.click(screen.getAllByRole("button", { name: en.checkout.discount.apply })[0]!);
      expect(applyDiscount).toHaveBeenCalledWith("checkout-1", "OLD");
    } else {
      fireEvent.click(
        screen.getAllByRole("button", {
          name: en.checkout.discount.removeLabel.replace("{code}", "SAVE"),
        })[0]!,
      );
      expect(removeDiscount).toHaveBeenCalledWith("checkout-1", "SAVE");
    }
    setCookies(null, 2);
    page.rerender(view({ renderedStamp: 2, session: saved }));
    await act(async () => {
      resolveAction(
        action === "apply"
          ? { ok: false, reason: "rejected", rejection: "minimum_not_met" }
          : { ok: false, reason: "network" },
      );
    });
    expect(
      screen.queryByText(en.checkout.discount.reasons.minimum_not_met),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(en.checkout.networkErrorBody)).not.toBeInTheDocument();
  });

  it("allows discount apply without a rendered stamp", async () => {
    setCookies(0, 9);
    render(view());
    fireEvent.change(screen.getAllByLabelText(en.checkout.discount.label)[0]!, {
      target: { value: "DRAFT" },
    });
    fireEvent.click(screen.getAllByRole("button", { name: en.checkout.discount.apply })[0]!);
    await waitFor(() => expect(applyDiscount).toHaveBeenCalledWith("checkout-1", "DRAFT"));
  });

  it("ignores a response after the old session unmounts", async () => {
    setCookies(0, 1);
    let resolveApply!: (value: unknown) => void;
    applyDiscount.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveApply = resolve;
      }),
    );
    const page = render(view({ renderedStamp: 1, session: session({ id: "checkout-a" }) }));
    fireEvent.change(screen.getAllByLabelText(en.checkout.discount.label)[0]!, {
      target: { value: "OLD" },
    });
    fireEvent.click(screen.getAllByRole("button", { name: en.checkout.discount.apply })[0]!);
    expect(applyDiscount).toHaveBeenCalledWith("checkout-a", "OLD");
    setCookies(null, 2);
    page.rerender(view({ renderedStamp: 2, session: session({ id: "checkout-b" }) }));
    const input = screen.getAllByLabelText(en.checkout.discount.label)[0]!;
    fireEvent.change(input, { target: { value: "NEW" } });
    await act(async () => {
      resolveApply({ ok: false, reason: "rejected", rejection: "minimum_not_met" });
    });
    expect(input).toHaveValue("NEW");
    expect(
      screen.queryByText(en.checkout.discount.reasons.minimum_not_met),
    ).not.toBeInTheDocument();
  });

  it("does not clear a fresh banner when an old removal succeeds", async () => {
    setCookies(0, 1);
    let resolveRemove!: (value: CheckoutActionResult) => void;
    removeDiscount.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRemove = resolve;
      }),
    );
    applyDiscount.mockResolvedValueOnce({ ok: false, reason: "network" });
    const saved = session({
      discount: { codes: [{ code: "SAVE", applicable: true, reason: null }], applied: [] },
    });
    const page = render(view({ renderedStamp: 1, session: saved }));
    fireEvent.click(
      screen.getAllByRole("button", {
        name: en.checkout.discount.removeLabel.replace("{code}", "SAVE"),
      })[0]!,
    );
    expect(removeDiscount).toHaveBeenCalledWith("checkout-1", "SAVE");
    setCookies(null, 2);
    page.rerender(view({ renderedStamp: 2, session: saved }));
    const input = screen.getAllByLabelText(en.checkout.discount.label)[1]!;
    fireEvent.change(input, { target: { value: "NEW" } });
    fireEvent.click(screen.getAllByRole("button", { name: en.checkout.discount.apply })[1]!);
    await waitFor(() => expect(screen.getByText(en.checkout.networkErrorBody)).toBeInTheDocument());
    await act(async () => {
      resolveRemove({ ok: true, checkoutSessionId: "checkout-1" });
    });
    expect(screen.getByText(en.checkout.networkErrorBody)).toBeInTheDocument();
  });

  it.each([
    [0, "click"],
    [0, "Enter"],
    [1, "click"],
    [1, "Enter"],
  ] as const)("applies in summary %i by %s and removes after settlement", async (index, method) => {
    setCookies(0, 1);
    const saved = session({
      discount: { codes: [{ code: "SAVE", applicable: true, reason: null }], applied: [] },
    });
    render(view({ renderedStamp: 1, session: saved }));
    const input = screen.getAllByLabelText(en.checkout.discount.label)[index]!;
    const apply = screen.getAllByRole("button", { name: en.checkout.discount.apply })[index]!;
    const remove = screen.getAllByRole("button", {
      name: en.checkout.discount.removeLabel.replace("{code}", "SAVE"),
    })[index]!;
    fireEvent.change(input, { target: { value: "FRESH" } });
    expect(input).toBeInTheDocument();
    expect(input).toBeEnabled();
    expect(apply).toBeInTheDocument();
    expect(apply).toBeEnabled();
    expect(apply.closest("[inert]")).toBeNull();
    await act(async () => {
      if (method === "click") fireEvent.click(apply);
      else fireEvent.keyDown(input, { key: "Enter" });
    });
    expect(applyDiscount).toHaveBeenCalledTimes(1);
    expect(applyDiscount).toHaveBeenCalledWith("checkout-1", "FRESH");
    expect(input).toHaveValue("");
    expect(remove).toBeInTheDocument();
    expect(remove).toBeEnabled();
    expect(remove.closest("[inert]")).toBeNull();
    expect(removeDiscount).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(remove);
    });
    expect(applyDiscount).toHaveBeenCalledTimes(1);
    expect(removeDiscount).toHaveBeenCalledTimes(1);
    expect(removeDiscount).toHaveBeenCalledWith("checkout-1", "SAVE");
    expect(remove).toBeEnabled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it.each([
    [0, "click"],
    [0, "Enter"],
    [0, "remove"],
    [1, "click"],
    [1, "Enter"],
    [1, "remove"],
  ] as const)(
    "refuses stale action in summary %i by %s on an interactive control",
    async (index, method) => {
      setCookies(0, 1);
      const saved = session({
        discount: { codes: [{ code: "SAVE", applicable: true, reason: null }], applied: [] },
      });
      render(view({ renderedStamp: 1, session: saved }));
      const input = screen.getAllByLabelText(en.checkout.discount.label)[index]!;
      const apply = screen.getAllByRole("button", { name: en.checkout.discount.apply })[index]!;
      const remove = screen.getAllByRole("button", {
        name: en.checkout.discount.removeLabel.replace("{code}", "SAVE"),
      })[index]!;
      fireEvent.change(input, { target: { value: "STALE" } });
      setCookies(null, 2);
      for (const control of [input, apply, remove]) {
        expect(control).toBeInTheDocument();
        expect(control).toBeEnabled();
        expect(control.closest("[inert]")).toBeNull();
      }
      await act(async () => {
        if (method === "click") fireEvent.click(apply);
        else if (method === "Enter") fireEvent.keyDown(input, { key: "Enter" });
        else fireEvent.click(remove);
      });
      expect(applyDiscount).not.toHaveBeenCalled();
      expect(removeDiscount).not.toHaveBeenCalled();
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(input.closest("[inert]")).toHaveAttribute("aria-busy", "true");
    },
  );
});

describe("CheckoutView: session identity", () => {
  it("isolates addresses and payment when B replaces A and submits only B data", async () => {
    setCookies(0, 1);
    const address = (name: string, line1: string) => ({
      name,
      line1,
      line2: "",
      city: "Cairo",
      phone: "01012345678",
      postalCode: "",
      country: "EG",
      province: "EG-C",
    });
    const a = session({
      id: "checkout-a",
      contactEmail: "a@example.test",
      shippingAddress: address("Alice", "A Street"),
      billingAddress: address("Alice Billing", "A Billing"),
      selectedPaymentMethod: "cod",
    });
    const b = session({
      id: "checkout-b",
      contactEmail: "b@example.test",
      shippingAddress: address("Bob", "B Street"),
      billingAddress: address("Bob Billing", "B Billing"),
      selectedPaymentMethod: "stripe",
    });
    completeCheckout.mockResolvedValueOnce({ ok: false, reason: "validation" });
    const page = render(view({ renderedStamp: 1, session: a }));
    expect(screen.getByDisplayValue("Alice")).toBeInTheDocument();
    fireEvent.click(screen.getByDisplayValue("stripe"));
    expect(screen.getByDisplayValue("stripe")).toBeChecked();
    setCookies(null, 2);
    page.rerender(view({ renderedStamp: 2, session: b }));
    expect(field(en.checkout.contact.label)).toHaveValue("b@example.test");
    expect(screen.getByDisplayValue("Bob")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("Alice Billing")).not.toBeInTheDocument();
    expect(screen.getByDisplayValue("Bob Billing")).toBeInTheDocument();
    type(en.checkout.contact.label, "b-edited@example.test");
    fireEvent.change(screen.getByDisplayValue("B Street"), { target: { value: "B Updated" } });
    await waitFor(() =>
      expect(selectShippingSpy).toHaveBeenCalledWith("checkout-b", "rate-standard"),
    );
    fireEvent.click(submit());
    await waitFor(() =>
      expect(billingSpy).toHaveBeenCalledWith(
        "checkout-b",
        expect.objectContaining({ name: "Bob Billing", line1: "B Billing" }),
      ),
    );
    expect(contact).toHaveBeenCalledWith("checkout-b", "b-edited@example.test");
    expect(addressSpy).toHaveBeenCalledWith(
      "checkout-b",
      expect.objectContaining({ name: "Bob", line1: "B Updated" }),
    );
    expect(screen.getByDisplayValue("cod")).toBeChecked();
    expect(paymentSpy).toHaveBeenCalledWith("checkout-b", "cod", "cod");
    expect(completeCheckout).toHaveBeenCalledWith("checkout-b", expect.any(String));
  });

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

  it("retries account contact after its stale response on a fresh same-id render", async () => {
    setCookies(0, 1);
    let resolveContact!: (value: CheckoutActionResult) => void;
    contact.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveContact = resolve;
      }),
    );
    const page = render(view({ renderedStamp: 1, accountEmail: "account@example.test" }));
    await waitFor(() => expect(contact).toHaveBeenCalledTimes(1));
    setCookies(null, 2);
    page.rerender(view({ renderedStamp: 2, accountEmail: "account@example.test" }));
    expect(contact).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveContact({ ok: true, checkoutSessionId: "checkout-1" });
    });
    await waitFor(() => expect(contact).toHaveBeenCalledTimes(2));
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

  it("releases an initial quote suppressed in the queue for the fresh same-id render", async () => {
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
    setCookies(null, 2);
    page.rerender(view({ renderedStamp: 2, session: saved }));
    await waitFor(() => expect(quote).toHaveBeenCalledTimes(1));
    expect(quote).toHaveBeenCalledWith("checkout-1");
  });

  it("releases a fresh quote after an old in-flight quote resolves", async () => {
    setCookies(0, 1);
    let resolveQuote!: (value: ShippingQuoteActionResult) => void;
    quote.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveQuote = resolve;
      }),
    );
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
    await waitFor(() => expect(quote).toHaveBeenCalledTimes(1));
    setCookies(null, 2);
    page.rerender(view({ renderedStamp: 2, session: saved }));
    await act(async () => {
      resolveQuote({ ok: true, checkoutSessionId: "checkout-1", quotes: [] });
    });
    await waitFor(() => expect(quote).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Standard shipping")).toBeInTheDocument();
  });

  it("does not recalculate when shipping selection resolves stale", async () => {
    setCookies(0, 1);
    let resolveSelection!: (value: CheckoutActionResult) => void;
    selectShippingSpy.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveSelection = resolve;
      }),
    );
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
    render(view({ renderedStamp: 1, session: saved }));
    await waitFor(() => expect(selectShippingSpy).toHaveBeenCalledTimes(1));
    setCookies(null, 2);
    await act(async () => {
      resolveSelection({ ok: true, checkoutSessionId: "checkout-1" });
    });
    expect(recalculateSpy).not.toHaveBeenCalled();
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

  it("does not continue to payment after billing resolves stale", async () => {
    setCookies(0, 1);
    let resolveBilling!: (value: CheckoutActionResult) => void;
    billingSpy.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveBilling = resolve;
      }),
    );
    render(view({ renderedStamp: 1 }));
    fillEverything();
    fireEvent.click(submit());
    await waitFor(() => expect(billingSpy).toHaveBeenCalledTimes(1));
    setCookies(null, 2);
    await act(async () => {
      resolveBilling({ ok: true, checkoutSessionId: "checkout-1" });
    });
    expect(paymentSpy).not.toHaveBeenCalled();
    expect(completeCheckout).not.toHaveBeenCalled();
  });

  it("unlocks a fresh same-id render after stale preparation settles", async () => {
    setCookies(0, 1);
    let resolveBilling!: (value: CheckoutActionResult) => void;
    billingSpy.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveBilling = resolve;
      }),
    );
    const page = render(view({ renderedStamp: 1 }));
    fillEverything();
    fireEvent.click(submit());
    await waitFor(() => expect(billingSpy).toHaveBeenCalledTimes(1));
    setCookies(null, 2);
    await act(async () => {
      resolveBilling({ ok: true, checkoutSessionId: "checkout-1" });
    });
    page.rerender(view({ renderedStamp: 2 }));
    expect(field(en.checkout.address.name)).not.toBeDisabled();
    expect(paymentSpy).not.toHaveBeenCalled();
    expect(completeCheckout).not.toHaveBeenCalled();
  });

  it("keeps an in-flight submission locked across a fresh same-id render until it settles", async () => {
    setCookies(0, 1);
    let resolveBilling!: (value: CheckoutActionResult) => void;
    billingSpy.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveBilling = resolve;
      }),
    );
    const page = render(view({ renderedStamp: 1 }));
    fillEverything();
    fireEvent.click(submit());
    await waitFor(() => expect(billingSpy).toHaveBeenCalledTimes(1));
    setCookies(null, 2);
    page.rerender(view({ renderedStamp: 2 }));
    expect(field(en.checkout.address.name)).toBeDisabled();
    const processing = screen.getByRole("button", { name: /Processing/ });
    expect(processing).toBeDisabled();
    fireEvent.click(processing);
    expect(billingSpy).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveBilling({ ok: true, checkoutSessionId: "checkout-1" });
    });
    expect(field(en.checkout.address.name)).not.toBeDisabled();
    expect(paymentSpy).not.toHaveBeenCalled();
  });

  it("suppresses a delayed address save after a newer write", async () => {
    setCookies(0, 1);
    render(view({ renderedStamp: 1 }));
    fillEverything();
    fireEvent.blur(field(en.checkout.address.name));
    setCookies(null, 2);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 700));
    });
    expect(addressSpy).not.toHaveBeenCalled();
    expect(quote).not.toHaveBeenCalled();
  });

  it("keeps an ambiguous completion locked after a same-id refresh", async () => {
    setCookies(0, 1);
    let resolveCompletion!: (value: CompleteCheckoutResult) => void;
    completeCheckout.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCompletion = resolve;
      }),
    );
    const page = render(view({ renderedStamp: 1 }));
    fillEverything();
    fireEvent.click(submit());
    await waitFor(() => expect(completeCheckout).toHaveBeenCalledTimes(1));
    const key = completeCheckout.mock.calls[0]?.[1];
    setCookies(null, 2);
    await act(async () => {
      resolveCompletion({ ok: true, checkoutSessionId: "checkout-1", cartCount: 0 });
    });
    page.rerender(view({ renderedStamp: 2 }));
    expect(field(en.checkout.address.name)).toBeDisabled();
    expect(initiatePayment).not.toHaveBeenCalled();
    completeCheckout.mockResolvedValueOnce({ ok: false, reason: "network" });
    fireEvent.click(submit());
    await waitFor(() => expect(completeCheckout).toHaveBeenCalledTimes(2));
    expect(completeCheckout.mock.calls[1]?.[1]).toBe(key);
    expect(billingSpy).toHaveBeenCalledTimes(1);
  });

  it("does not overwrite a newer cart or open payment after late completion", async () => {
    setCookies(3, 1);
    let resolveCompletion!: (value: CompleteCheckoutResult) => void;
    completeCheckout.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCompletion = resolve;
      }),
    );
    const page = render(view({ renderedStamp: 1 }));
    fillEverything();
    fireEvent.click(submit());
    await waitFor(() => expect(completeCheckout).toHaveBeenCalledTimes(1));
    const key = completeCheckout.mock.calls[0]?.[1];
    setCookies(7, 2);
    await act(async () => {
      resolveCompletion({ ok: true, checkoutSessionId: "checkout-1", cartCount: 0 });
    });
    expect(readCartCount(document.cookie)).toBe(7);
    expect(initiatePayment).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(submit().closest("[inert]")).toHaveAttribute("aria-busy", "true");
    page.rerender(view({ renderedStamp: 2 }));
    expect(submit().closest("[inert]")).toBeNull();
    expect(completeCheckout).toHaveBeenCalledTimes(1);
    completeCheckout.mockResolvedValueOnce({ ok: false, reason: "network" });
    fireEvent.click(submit());
    await waitFor(() => expect(completeCheckout).toHaveBeenCalledTimes(2));
    expect(completeCheckout.mock.calls[1]?.[1]).toBe(key);
  });

  it("ignores an unmounted deferred completion after a newer write", async () => {
    setCookies(3, 1);
    let resolveCompletion!: (value: CompleteCheckoutResult) => void;
    completeCheckout.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCompletion = resolve;
      }),
    );
    const page = render(view({ renderedStamp: 1 }));
    fillEverything();
    fireEvent.click(submit());
    await waitFor(() => expect(completeCheckout).toHaveBeenCalledTimes(1));
    page.unmount();
    setCookies(7, 2);
    await act(async () => {
      resolveCompletion({ ok: true, checkoutSessionId: "checkout-1", cartCount: 0 });
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(initiatePayment).not.toHaveBeenCalled();
    expect(readCartCount(document.cookie)).toBe(7);
  });

  it("does not navigate when payment resolves after a newer cart write", async () => {
    setCookies(3, 1);
    let resolvePayment!: (value: PaymentInitiationResult) => void;
    initiatePayment.mockReturnValueOnce(
      new Promise((resolve) => {
        resolvePayment = resolve;
      }),
    );
    completeCheckout.mockResolvedValue({ ok: true, checkoutSessionId: "checkout-1", cartCount: 0 });
    render(view({ renderedStamp: 1 }));
    fillEverything();
    fireEvent.click(submit());
    await waitFor(() => expect(initiatePayment).toHaveBeenCalledTimes(1));
    setCookies(7, readCartWriteStamp(document.cookie) + 1);
    await act(async () => {
      resolvePayment({ ok: true, next: "confirmation" });
    });
    expect(push).not.toHaveBeenCalled();
  });

  it("does not submit when the stamp changes before the click", async () => {
    completeCheckout.mockResolvedValue({ ok: false, reason: "network" });
    setCookies(0, 1);
    const page = render(view({ renderedStamp: 1 }));
    fillEverything();
    setCookies(null, 2);
    fireEvent.click(submit());
    fireEvent.click(submit());
    await Promise.resolve();
    expect(contact).not.toHaveBeenCalled();
    expect(completeCheckout).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(submit().closest("[inert]")).toHaveAttribute("aria-busy", "true");
    setCookies(null, 3);
    fireEvent.click(submit());
    expect(refresh).toHaveBeenCalledTimes(2);
    page.rerender(view({ renderedStamp: 3 }));
    expect(submit().closest("[inert]")).toBeNull();
    expect(completeCheckout).not.toHaveBeenCalled();
    fireEvent.click(submit());
    await waitFor(() => expect(completeCheckout).toHaveBeenCalledTimes(1));
  });

  it("does not initiate payment when the stamp changes before a placed-panel click", async () => {
    setCookies(0, 1);
    const placed = session({ orderRef: "order-1" });
    const page = render(view({ renderedStamp: 1, session: placed }));
    setCookies(null, 2);
    fireEvent.click(screen.getByRole("button", { name: en.checkout.paymentPayNow }));
    fireEvent.click(screen.getByRole("button", { name: en.checkout.paymentPayNow }));
    await Promise.resolve();
    expect(initiatePayment).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(submit().closest("[inert]")).toHaveAttribute("aria-busy", "true");
    page.rerender(view({ renderedStamp: 2, session: placed }));
    expect(submit().closest("[inert]")).toBeNull();
    expect(initiatePayment).not.toHaveBeenCalled();
    fireEvent.click(submit());
    await waitFor(() => expect(initiatePayment).toHaveBeenCalledTimes(1));
    expect(completeCheckout).not.toHaveBeenCalled();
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
  it.each(["pageshow", "newer write"])(
    "allows own-stamp payment retry but blocks it after %s",
    async (stop) => {
      setCookies(3, 1);
      completeCheckout.mockResolvedValue({
        ok: true,
        checkoutSessionId: "checkout-1",
        cartCount: 0,
      });
      initiatePayment.mockResolvedValue({ ok: false, reason: "network" });
      render(view({ renderedStamp: 1 }));
      fillEverything();
      fireEvent.click(submit());
      await waitFor(() => expect(initiatePayment).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(submit()).toBeEnabled());
      fireEvent.click(submit());
      await waitFor(() => expect(initiatePayment).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(submit()).toBeEnabled());
      expect(initiatePayment.mock.calls[0]?.[1]).toBe(initiatePayment.mock.calls[1]?.[1]);
      expect(completeCheckout).toHaveBeenCalledTimes(1);
      if (stop === "pageshow") {
        act(() => {
          window.dispatchEvent(new Event("pageshow"));
        });
      } else {
        setCookies(7, readCartWriteStamp(document.cookie) + 1);
      }
      fireEvent.click(submit());
      expect(initiatePayment).toHaveBeenCalledTimes(2);
      expect(completeCheckout).toHaveBeenCalledTimes(1);
      expect(push).not.toHaveBeenCalled();
    },
  );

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
