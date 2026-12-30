import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { formatCurrency } from "@/lib/format";
import { attemptKey, clearAttemptKey, peekAttemptKey } from "@/lib/checkout-attempt-key";
import { en } from "@/messages/en";
import { ar } from "@/messages/ar";
import { COUNTRY_CODES } from "@platform/regions";
import { countryName, type ShippableCountries } from "@/lib/checkout-address";
import type { CheckoutSessionSummary } from "@/lib/runtime-api";
import type {
  CheckoutActionResult,
  CompleteCheckoutResult,
  CompletionStatusResult,
  DiscountCodeActionResult,
  PaymentInitiationResult,
  RecalculateActionResult,
  ShippingQuoteActionResult,
} from "@/app/(store)/checkout/actions";
import { CheckoutView } from "./checkout-view";

/** Every action call, in order, so a test can assert the exact sequence a submit runs. */
const calls: string[] = [];

const setContactEmail = vi.fn<(id: string, email: string) => Promise<CheckoutActionResult>>();
const setShippingAddress = vi.fn<(id: string, address: unknown) => Promise<CheckoutActionResult>>();
const requestShippingQuote = vi.fn<(id: string) => Promise<ShippingQuoteActionResult>>();
const selectShipping = vi.fn<(id: string, method: string) => Promise<CheckoutActionResult>>();
const setBillingAddress = vi.fn<(id: string, address: unknown) => Promise<CheckoutActionResult>>();
const selectPayment =
  vi.fn<(id: string, ref: string, provider: string) => Promise<CheckoutActionResult>>();
const recalculate = vi.fn<(id: string) => Promise<RecalculateActionResult>>();
const requestTax = vi.fn<(id: string) => Promise<CheckoutActionResult>>();
const completeCheckout = vi.fn<(id: string, key: string) => Promise<CompleteCheckoutResult>>();
const checkCompletion = vi.fn<(id: string) => Promise<CompletionStatusResult>>();
const initiatePayment = vi.fn<(id: string, key: string) => Promise<PaymentInitiationResult>>();
const applyDiscountCode = vi.fn<(id: string, code: string) => Promise<DiscountCodeActionResult>>();
const removeDiscountCode = vi.fn<(id: string, code: string) => Promise<CheckoutActionResult>>();

vi.mock("@/app/(store)/checkout/actions", () => ({
  setContactEmail: (id: string, email: string) => setContactEmail(id, email),
  setShippingAddress: (id: string, address: unknown) => setShippingAddress(id, address),
  requestShippingQuote: (id: string) => requestShippingQuote(id),
  selectShipping: (id: string, method: string) => selectShipping(id, method),
  setBillingAddress: (id: string, address: unknown) => setBillingAddress(id, address),
  selectPayment: (id: string, ref: string, provider: string) => selectPayment(id, ref, provider),
  recalculate: (id: string) => recalculate(id),
  requestTax: (id: string) => requestTax(id),
  completeCheckout: (id: string, key: string) => completeCheckout(id, key),
  checkCompletion: (id: string) => checkCompletion(id),
  initiatePayment: (id: string, key: string) => initiatePayment(id, key),
  applyDiscountCode: (id: string, code: string) => applyDiscountCode(id, code),
  removeDiscountCode: (id: string, code: string) => removeDiscountCode(id, code),
}));

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));

const assign = vi.fn();
/** jsdom has no layout, so no `scrollIntoView`; browsers always do. */
const scrollIntoView = vi.fn();

const OK: CheckoutActionResult = { ok: true, checkoutSessionId: "checkout-1" };
const QUOTES = [
  { method: "rate-standard", name: "Standard shipping", rateAmountMinor: 500 },
  {
    method: "rate-express",
    name: "Express shipping",
    description: "1-2 days",
    rateAmountMinor: 1500,
  },
];
/** Every `recalculate` succeeds and reports these discount figures (`null`: unreadable). */
function recalculateWith(discounts: { order: number; shipping: number } | null): void {
  recalculate.mockImplementation(async () => {
    calls.push("recalculate");
    return { ok: true, checkoutSessionId: "checkout-1", discounts };
  });
}
const STANDARD = /Standard shipping/;
const EXPRESS = /Express shipping/;

beforeEach(() => {
  // Reset, not clear: `mockClear` keeps unused `...Once` answers, so one failed test would feed them to the next ones.
  vi.resetAllMocks();
  calls.length = 0;
  // Attempt keys outlive a test in sessionStorage and in memory: every test starts a fresh attempt.
  clearAttemptKey("complete", "checkout-1");
  clearAttemptKey("payment", "checkout-1");
  checkCompletion.mockResolvedValue({ ok: true, completed: false });
  window.HTMLElement.prototype.scrollIntoView = scrollIntoView;
  Object.defineProperty(window, "location", { value: { assign }, writable: true });
  for (const [name, mock] of Object.entries({
    setContactEmail,
    setShippingAddress,
    selectShipping,
    setBillingAddress,
    selectPayment,
    requestTax,
    completeCheckout,
    removeDiscountCode,
  })) {
    mock.mockImplementation(async () => {
      calls.push(name);
      return OK;
    });
  }
  recalculateWith({ order: 0, shipping: 0 });
  applyDiscountCode.mockResolvedValue({ ok: true, checkoutSessionId: "checkout-1" });
  requestShippingQuote.mockImplementation(async () => {
    calls.push("requestShippingQuote");
    return { ok: true, checkoutSessionId: "checkout-1", quotes: QUOTES };
  });
  initiatePayment.mockImplementation(async () => {
    calls.push("initiatePayment");
    return { ok: true, next: "confirmation" };
  });
});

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

const METHODS = ["cod", "stripe"] as const;
const saved = {
  name: "Mona Ali",
  phone: "01012345678",
  line1: "1 Main St",
  city: "Cairo",
  postalCode: "",
  country: "EG",
  province: "EG-C",
};
const SHIPS_TO: ShippableCountries = {
  countries: ["EG", "SA", "AE", "US", "GB", "CA", "DZ"],
  restOfWorld: false,
};

function renderView(
  props: {
    session?: CheckoutSessionSummary;
    paymentMethods?: readonly string[] | null;
    accountEmail?: string | null;
    shippable?: ShippableCountries | null;
    locale?: "en" | "ar";
  } = {},
) {
  const locale = props.locale ?? "en";
  return render(
    <CheckoutView
      session={props.session ?? session()}
      t={locale === "ar" ? (ar as unknown as typeof en) : en}
      locale={locale}
      accountEmail={props.accountEmail ?? null}
      paymentMethods={props.paymentMethods === undefined ? METHODS : props.paymentMethods}
      shippableCountries={props.shippable === undefined ? SHIPS_TO : props.shippable}
    />,
  );
}

const field = (label: string) => screen.getByLabelText(label) as HTMLInputElement;
const submit = () => screen.getByRole("button", { name: /Complete order|Pay now/ });

function type(label: string, value: string): void {
  fireEvent.change(field(label), { target: { value } });
}

/** Fills the contact and delivery sections with a complete, valid address. */
function fillEverything(overrides: Record<string, string> = {}): void {
  const values = {
    email: "guest@example.com",
    name: "Mona Ali",
    line1: "1 Main St",
    city: "Cairo",
    phone: "٠١٠ ١٢٣٤ ٥٦٧٨",
    province: "EG-C",
    ...overrides,
  };
  type(en.checkout.contact.label, values.email);
  type(en.checkout.address.name, values.name);
  type(en.checkout.address.line1, values.line1);
  type(en.checkout.address.city, values.city);
  type(en.checkout.address.phone, values.phone);
  if (values.province !== "") type(en.checkout.address.governorate, values.province);
}

describe("CheckoutView — one page (Plan 3A)", () => {
  it("renders contact, delivery, shipping method, payment and billing on one page, with no stepper", () => {
    renderView();

    for (const heading of [
      en.checkout.sections.contact,
      en.checkout.sections.delivery,
      en.checkout.sections.shippingMethod,
      en.checkout.sections.payment,
      en.checkout.sections.billing,
    ]) {
      expect(screen.getByRole("heading", { level: 2, name: heading })).toBeInTheDocument();
    }
    expect(document.querySelectorAll("form")).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: /Complete order|Pay now/ })).toHaveLength(1);
  });

  it("labels the delivery fields, with the postal code optional and the phone required", () => {
    renderView();

    expect(field(en.checkout.address.country).tagName).toBe("SELECT");
    expect(field(en.checkout.address.country).value).toBe("EG");
    expect(field(en.checkout.address.name)).toBeRequired();
    expect(field(en.checkout.address.line1)).toBeRequired();
    expect(field(en.checkout.address.city)).toBeRequired();
    expect(field(en.checkout.address.postalCode)).not.toBeRequired();
    const phone = field(en.checkout.address.phone);
    expect(phone).toBeRequired();
    expect(phone).toHaveAttribute("type", "tel");
    expect(phone).toHaveAttribute("dir", "ltr");
    expect(screen.getByText(en.checkout.address.phoneHint)).toBeInTheDocument();
  });

  it("offers the shop's zone countries, named in the page's language", () => {
    renderView();

    const options = within(field(en.checkout.address.country)).getAllByRole("option");
    expect(options.map((option) => option.getAttribute("value")).sort()).toEqual(
      [...SHIPS_TO.countries].sort(),
    );
    expect(screen.getByRole("option", { name: "Egypt" })).toBeInTheDocument();
  });
});

describe("CheckoutView — contact", () => {
  it("asks for an email when the shopper is not signed in", () => {
    renderView();

    expect(field(en.checkout.contact.label)).toHaveAttribute("type", "email");
    expect(field(en.checkout.contact.label)).toBeRequired();
  });

  it("shows a signed-in customer's email as text with no field, and applies it once", async () => {
    renderView({ accountEmail: "me@example.com" });

    expect(screen.getByText(`${en.checkout.signedInAs} me@example.com`)).toBeInTheDocument();
    expect(screen.queryByLabelText(en.checkout.contact.label)).not.toBeInTheDocument();
    await waitFor(() => expect(setContactEmail).toHaveBeenCalledTimes(1));
    expect(setContactEmail).toHaveBeenCalledWith("checkout-1", "me@example.com");
  });

  it("does not re-apply the account email when the session already has it", () => {
    renderView({
      accountEmail: "me@example.com",
      session: session({ contactEmail: "me@example.com" }),
    });

    expect(setContactEmail).not.toHaveBeenCalled();
  });
});

describe("CheckoutView — shipping methods follow a complete address", () => {
  it("shows a hint, and no methods, until the address is complete", () => {
    renderView();

    expect(screen.getByText(en.checkout.shippingMethodHint)).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: STANDARD })).not.toBeInTheDocument();
    expect(setShippingAddress).not.toHaveBeenCalled();
  });

  it("saves the address, quotes it and pre-selects the first method once it is complete", async () => {
    renderView();
    fillEverything();

    fireEvent.blur(field(en.checkout.address.phone));

    const standard = await screen.findByRole("radio", { name: STANDARD }, { timeout: 3000 });
    // The methods are listed before the first one is selected and priced.
    await waitFor(() => expect(standard).toBeChecked());
    await waitFor(() => expect(recalculate).toHaveBeenCalled());
    expect(screen.getByRole("radio", { name: EXPRESS })).not.toBeChecked();
    expect(setShippingAddress).toHaveBeenCalledWith("checkout-1", {
      name: "Mona Ali",
      phone: "01012345678",
      line1: "1 Main St",
      line2: "",
      city: "Cairo",
      postalCode: "",
      country: "EG",
      province: "EG-C",
    });
    expect(selectShipping).toHaveBeenCalledTimes(1);
    expect(selectShipping).toHaveBeenCalledWith("checkout-1", "rate-standard");
    expect(screen.queryByText(en.checkout.shippingMethodHint)).not.toBeInTheDocument();
  });

  it("does not save while the address is incomplete or the phone is invalid", async () => {
    renderView();
    fillEverything({ phone: "12ab" });

    fireEvent.blur(field(en.checkout.address.phone));
    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(setShippingAddress).not.toHaveBeenCalled();
  });

  it("selecting another method selects it and recalculates", async () => {
    renderView();
    fillEverything();
    fireEvent.blur(field(en.checkout.address.phone));
    const express = await screen.findByRole("radio", { name: EXPRESS }, { timeout: 3000 });
    selectShipping.mockClear();
    recalculate.mockClear();

    fireEvent.click(express);

    await waitFor(() => expect(selectShipping).toHaveBeenCalledWith("checkout-1", "rate-express"));
    await waitFor(() => expect(recalculate).toHaveBeenCalled());
  });

  it("resumes with the methods listed when the session already holds a complete address", async () => {
    renderView({
      session: session({
        contactEmail: "guest@example.com",
        shippingAddress: saved,
        selectedShippingMethod: "rate-standard",
      }),
    });

    expect(
      await screen.findByRole("radio", {
        name: STANDARD,
      }),
    ).toBeChecked();
    expect(setShippingAddress).not.toHaveBeenCalled();
    expect(selectShipping).not.toHaveBeenCalled();
  });
});

describe("CheckoutView — pre-filling from the session", () => {
  it("fills every field from what the server already holds", () => {
    renderView({
      session: session({
        contactEmail: "guest@example.com",
        shippingAddress: { ...saved, line2: "Flat 4", postalCode: "11511" },
      }),
    });

    expect(field(en.checkout.contact.label).value).toBe("guest@example.com");
    expect(field(en.checkout.address.name).value).toBe("Mona Ali");
    expect(field(en.checkout.address.phone).value).toBe("01012345678");
    expect(field(en.checkout.address.line1).value).toBe("1 Main St");
    expect(field(en.checkout.address.line2).value).toBe("Flat 4");
    expect(field(en.checkout.address.postalCode).value).toBe("11511");
  });

  it("pre-selects nothing for a free-text country the list does not hold, and requires a choice", () => {
    renderView({ session: session({ shippingAddress: { ...saved, country: "Egypt" } }) });

    expect(field(en.checkout.address.country).value).toBe("");
    expect(field(en.checkout.address.country)).toBeRequired();
  });
});

describe("CheckoutView — payment methods", () => {
  it("offers exactly the merchant's methods in API order, the first pre-selected", () => {
    renderView({ paymentMethods: ["cod", "stripe"] });

    const radios = screen.getAllByRole("radio", { name: /Cash on delivery|Card/ });
    expect(radios).toHaveLength(2);
    expect(radios[0]).toBeChecked();
    expect(radios[1]).not.toBeChecked();
    expect(screen.getByText(en.checkout.paymentSecure)).toBeInTheDocument();
  });

  it("describes the selected method", () => {
    renderView({ paymentMethods: ["cod", "stripe"] });
    expect(screen.getByText(en.checkout.paymentDescription.offline)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: en.checkout.paymentMethod.stripe }));

    expect(screen.getByText(en.checkout.paymentDescription.online)).toBeInTheDocument();
  });

  it("shows no invented card option when only cash on delivery is enabled", () => {
    renderView({ paymentMethods: ["cod"] });

    expect(screen.getAllByRole("radio", { name: /Cash on delivery/ })).toHaveLength(1);
    expect(screen.queryByRole("radio", { name: en.checkout.paymentMethod.stripe })).toBeNull();
  });

  it("renders an unknown provider key as-is", () => {
    renderView({ paymentMethods: ["fawry"] });

    expect(screen.getByRole("radio", { name: "fawry" })).toBeInTheDocument();
  });

  it("fails closed, and the submit says why instead of going on, when the merchant enabled nothing", () => {
    renderView({ paymentMethods: [] });

    expect(screen.getByRole("alert")).toHaveTextContent(en.checkout.paymentNoMethods);
    fireEvent.click(submit());
    expect(completeCheckout).not.toHaveBeenCalled();
    expect(screen.getAllByRole("alert")[0]).toHaveTextContent(en.checkout.paymentNoMethods);
  });

  it("fails closed with a distinct message when the list could not be loaded", () => {
    renderView({ paymentMethods: null });

    expect(screen.getByRole("alert")).toHaveTextContent(en.checkout.paymentMethodsUnavailable);
    fireEvent.click(submit());
    expect(completeCheckout).not.toHaveBeenCalled();
    expect(screen.getAllByRole("alert")[0]).toHaveTextContent(
      en.checkout.paymentMethodsUnavailable,
    );
  });

  it("labels the button Complete order for cash on delivery and Pay now for a card", () => {
    renderView({ paymentMethods: ["cod", "stripe"] });
    expect(screen.getByRole("button", { name: en.checkout.completeOrder })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: en.checkout.paymentMethod.stripe }));

    expect(screen.getByRole("button", { name: en.checkout.paymentPayNow })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: en.checkout.completeOrder })).toBeNull();
  });
});

describe("CheckoutView — billing address", () => {
  it("defaults to the shipping address, with no extra fields", () => {
    renderView();

    expect(screen.getByRole("radio", { name: en.checkout.sameAsShipping })).toBeChecked();
    expect(screen.getAllByLabelText(en.checkout.address.line1)).toHaveLength(1);
  });

  it("reveals a second set of fields, with the phone optional, for a different billing address", () => {
    renderView();

    fireEvent.click(screen.getByRole("radio", { name: en.checkout.differentBilling }));

    expect(screen.getAllByLabelText(en.checkout.address.line1)).toHaveLength(2);
    expect(screen.getByLabelText(en.checkout.address.phoneOptional)).not.toBeRequired();
  });
});

describe("CheckoutView — Complete order runs everything in order", () => {
  it("sets contact, shipping, billing, payment, tax, totals, completes, then opens the payment", async () => {
    renderView();
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"));
    const first = (name: string) => calls.indexOf(name);
    expect(first("setContactEmail")).toBeLessThan(first("setShippingAddress"));
    expect(first("setShippingAddress")).toBeLessThan(first("requestShippingQuote"));
    expect(first("requestShippingQuote")).toBeLessThan(first("selectShipping"));
    expect(calls.slice(-6)).toEqual([
      "setBillingAddress",
      "selectPayment",
      "requestTax",
      "recalculate",
      "completeCheckout",
      "initiatePayment",
    ]);
    expect(setContactEmail).toHaveBeenCalledWith("checkout-1", "guest@example.com");
    expect(selectPayment).toHaveBeenCalledWith("checkout-1", "cod", "cod");
  });

  it("sets the header bubble's cookie to the authoritative current-cart count the action reports (0 after an ordinary cart checkout), and tells the bubble", async () => {
    expect.hasAssertions();
    document.cookie = "morbeh_cart_count=3; Path=/";
    completeCheckout.mockResolvedValue({ ...OK, cartCount: 0 });
    const seen = vi.fn();
    window.addEventListener("morbeh:cart-count", seen);
    renderView();
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(push).toHaveBeenCalled());
    expect(document.cookie).toContain("morbeh_cart_count=0");
    expect(seen).toHaveBeenCalled();
    window.removeEventListener("morbeh:cart-count", seen);
  });

  it("an invoice (or replayed) completion keeps the shopper's own cart count: the action reports 3, so the bubble shows 3, never 0", async () => {
    expect.hasAssertions();
    document.cookie = "morbeh_cart_count=3; Path=/";
    completeCheckout.mockResolvedValue({ ...OK, cartCount: 3 });
    renderView();
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(push).toHaveBeenCalled());
    expect(document.cookie).toContain("morbeh_cart_count=3");
    expect(document.cookie).not.toContain("morbeh_cart_count=0");
  });

  it("leaves the cookie alone when the action could not read the cart (null) or reports nothing", async () => {
    expect.hasAssertions();
    document.cookie = "morbeh_cart_count=3; Path=/";
    completeCheckout.mockResolvedValue({ ...OK, cartCount: null });
    renderView();
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(push).toHaveBeenCalled());
    expect(document.cookie).toContain("morbeh_cart_count=3");
  });

  it("normalizes the phone before sending, and sends the shipping address as billing when it is the same", async () => {
    renderView();
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(setBillingAddress).toHaveBeenCalled());
    const sent = setShippingAddress.mock.calls[0]?.[1];
    expect(sent).toMatchObject({ phone: "01012345678" });
    expect(setBillingAddress.mock.calls[0]?.[1]).toEqual(sent);
  });

  it("sends the separate billing address when one is chosen", async () => {
    renderView();
    fillEverything();
    fireEvent.click(screen.getByRole("radio", { name: en.checkout.differentBilling }));
    const [, billingLine1] = screen.getAllByLabelText(en.checkout.address.line1);
    const [, billingCity] = screen.getAllByLabelText(en.checkout.address.city);
    const [, billingProvince] = screen.getAllByLabelText(en.checkout.address.governorate);
    fireEvent.change(billingLine1 as HTMLInputElement, { target: { value: "9 Bill St" } });
    fireEvent.change(billingCity as HTMLInputElement, { target: { value: "Giza" } });
    fireEvent.change(billingProvince as HTMLInputElement, { target: { value: "EG-GZ" } });

    fireEvent.click(submit());

    await waitFor(() => expect(setBillingAddress).toHaveBeenCalled());
    expect(setBillingAddress.mock.calls[0]?.[1]).toMatchObject({
      line1: "9 Bill St",
      city: "Giza",
      province: "EG-GZ",
    });
  });

  it("does not repeat the contact or address calls the page already made", async () => {
    renderView({
      session: session({
        contactEmail: "guest@example.com",
        shippingAddress: saved,
        selectedShippingMethod: "rate-standard",
      }),
    });
    await screen.findByRole("radio", {
      name: STANDARD,
    });

    fireEvent.click(submit());

    await waitFor(() => expect(initiatePayment).toHaveBeenCalled());
    expect(setContactEmail).not.toHaveBeenCalled();
    expect(setShippingAddress).not.toHaveBeenCalled();
  });

  it("stops at the first failure: a billing failure calls neither selectPayment nor completeCheckout", async () => {
    setBillingAddress.mockResolvedValue({ ok: false, reason: "validation" });
    renderView();
    fillEverything();

    fireEvent.click(submit());

    expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.validationErrorBody);
    // The scroll runs in an effect after the banner renders, so a loaded runner can see the alert first.
    await waitFor(() => expect(scrollIntoView).toHaveBeenCalled());
    expect(selectPayment).not.toHaveBeenCalled();
    expect(completeCheckout).not.toHaveBeenCalled();
    expect(initiatePayment).not.toHaveBeenCalled();
    // Everything typed is still there.
    expect(field(en.checkout.address.name).value).toBe("Mona Ali");
    expect(field(en.checkout.address.line1).value).toBe("1 Main St");
    expect(field(en.checkout.contact.label).value).toBe("guest@example.com");
  });

  it("shows an ownership failure from the first step and does nothing after it", async () => {
    setContactEmail.mockResolvedValue({ ok: false, reason: "ownership" });
    renderView();
    fillEverything();

    fireEvent.click(submit());

    expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.ownershipErrorBody);
    expect(setShippingAddress).not.toHaveBeenCalled();
  });

  it("blocks an invalid phone with a field message and calls nothing", () => {
    renderView();
    fillEverything({ phone: "12ab" });

    fireEvent.click(submit());

    expect(screen.getByText(en.checkout.address.phoneInvalid)).toBeInTheDocument();
    expect(field(en.checkout.address.phone)).toHaveAttribute("aria-invalid", "true");
    expect(calls).toEqual([]);
  });

  it("blocks a missing required field and calls nothing", () => {
    renderView();
    fillEverything({ name: "" });

    fireEvent.click(submit());

    expect(calls).toEqual([]);
  });
});

describe("CheckoutView — after the order is placed, cash and a hosted checkout diverge", () => {
  it("a hosted-checkout method sends the shopper to the returned handle, not to confirmation", async () => {
    initiatePayment.mockResolvedValue({
      ok: true,
      next: "redirect",
      url: "https://pay.example.com/s/abc",
    });
    renderView({ paymentMethods: ["stripe"] });
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://pay.example.com/s/abc"));
    expect(push).not.toHaveBeenCalled();
  });

  it("shows an alert — and goes nowhere — when a redirect was required but there is no usable handle", async () => {
    initiatePayment.mockResolvedValue({ ok: false, reason: "handoff" });
    renderView({ paymentMethods: ["stripe"] });
    fillEverything();

    fireEvent.click(submit());

    expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.paymentHandoffError);
    expect(assign).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });

  it("a placed order shows only Pay now, and paying again never completes the order twice", async () => {
    initiatePayment.mockResolvedValue({ ok: false, reason: "network" });
    renderView({
      session: session({
        status: "completed",
        orderRef: "order-1",
        contactEmail: "guest@example.com",
        shippingAddress: saved,
        selectedShippingMethod: "rate-standard",
      }),
    });

    expect(screen.queryByLabelText(en.checkout.contact.label)).toBeNull();
    expect(screen.queryByLabelText(en.checkout.address.line1)).toBeNull();
    expect(screen.queryByRole("button", { name: en.checkout.completeOrder })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: en.checkout.paymentPayNow }));

    expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.paymentOpenError);
    expect(completeCheckout).not.toHaveBeenCalled();
    expect(setContactEmail).not.toHaveBeenCalled();
    expect(initiatePayment).toHaveBeenCalledTimes(1);
  });

  it("Pay now on a placed cash-on-delivery order goes to that order's thank-you page", async () => {
    expect.hasAssertions();
    initiatePayment.mockResolvedValue({ ok: true, next: "confirmation" });
    renderView({
      session: session({
        status: "completed",
        orderRef: "order-1",
        contactEmail: "guest@example.com",
        shippingAddress: saved,
        selectedShippingMethod: "rate-standard",
      }),
    });

    fireEvent.click(screen.getByRole("button", { name: en.checkout.paymentPayNow }));

    await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"));
    expect(completeCheckout).not.toHaveBeenCalled();
  });
});

describe("CheckoutView — a completion that timed out never leaves Processing spinning", () => {
  it("shows the localized network error and gives the button back, opening no payment", async () => {
    expect.hasAssertions();
    completeCheckout.mockResolvedValue({ ok: false, reason: "network" });
    renderView();
    fillEverything();

    fireEvent.click(submit());

    expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.networkErrorBody);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: en.checkout.processing })).toBeNull(),
    );
    expect(submit()).toBeEnabled();
    expect(initiatePayment).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
  });
});

describe("CheckoutView — out of stock at placement (Plan 2B-3)", () => {
  it("shows the message with a way back to the cart, and does not open a payment", async () => {
    completeCheckout.mockResolvedValue({ ok: false, reason: "out-of-stock" });
    renderView();
    fillEverything();

    fireEvent.click(submit());

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(en.checkout.outOfStock);
    expect(within(alert).getByRole("link", { name: en.checkout.backToCart })).toHaveAttribute(
      "href",
      "/cart",
    );
    expect(initiatePayment).not.toHaveBeenCalled();
  });
});

describe("CheckoutView — line pictures (Plan 2C-3)", () => {
  it("shows each line's picture with the quantity badge over it, like Shopify", () => {
    renderView({
      session: session({
        items: [
          {
            productId: "p1",
            title: "Linen Shirt",
            variantTitle: "L",
            quantity: 2,
            unitPriceAmountMinor: 12000,
            imageUrl: "https://cdn.example.test/shirt.webp",
          },
        ],
      }),
    });

    const summary = screen.getByRole("complementary");
    const img = within(summary).getByRole("img", { name: "Linen Shirt" });
    expect(img).toHaveAttribute("src", "https://cdn.example.test/shirt.webp");
    const badge = within(summary).getByLabelText(`${en.checkout.summary.quantity} 2`);
    expect(badge).toHaveTextContent("2");
    expect(badge.className).toContain("absolute");
    expect(badge.parentElement).toBe(img.parentElement);
  });

  it("keeps the quantity badge over a placeholder when a line has no picture", () => {
    renderView();
    const summary = screen.getByRole("complementary");
    expect(within(summary).queryByRole("img", { name: "Linen Shirt" })).toBeNull();
    expect(within(summary).getByLabelText(`${en.checkout.summary.quantity} 2`)).toBeInTheDocument();
    expect(within(summary).getByLabelText(en.product.gallery.noImage)).toBeInTheDocument();
  });
});

describe("CheckoutView — order summary", () => {
  it("lists each line with its variant, quantity and line total", () => {
    renderView();

    const summary = screen.getByRole("complementary");
    expect(within(summary).getByText("Linen Shirt")).toBeInTheDocument();
    expect(within(summary).getByText("L")).toBeInTheDocument();
    expect(within(summary).getByLabelText(`${en.checkout.summary.quantity} 2`)).toHaveTextContent(
      "2",
    );
    expect(within(summary).getAllByText(/240/).length).toBeGreaterThan(0);
  });

  it("asks for the shipping address, and totals the subtotal, until a method is selected", () => {
    renderView();

    const summary = screen.getByRole("complementary");
    expect(within(summary).getByText(en.checkout.summary.enterShippingAddress)).toBeInTheDocument();
    expect(within(summary).queryByText(en.checkout.summary.taxes)).toBeNull();
    expect(within(summary).getByText(en.checkout.summary.total)).toBeInTheDocument();
  });

  it("shows the server's shipping, taxes and total once they exist", () => {
    renderView({
      session: session({
        contactEmail: "guest@example.com",
        shippingAddress: saved,
        selectedShippingMethod: "rate-standard",
        totals: {
          subtotalMinor: 24000,
          shippingMinor: 500,
          taxMinor: 2400,
          grandTotalMinor: 26900,
        },
      }),
    });

    const summary = screen.getByRole("complementary");
    expect(within(summary).getByText(en.checkout.summary.taxes)).toBeInTheDocument();
    expect(within(summary).queryByText(en.checkout.summary.enterShippingAddress)).toBeNull();
    expect(within(summary).getAllByText(/269/).length).toBeGreaterThan(0);
  });

  it("also offers the summary as a collapsible block above the form on small screens", () => {
    renderView();

    expect(screen.getByText(en.checkout.summary.show)).toBeInTheDocument();
  });
});

describe("CheckoutView — where the shop ships (Plan 3C)", () => {
  it("offers every country when a rest-of-the-world zone exists", () => {
    renderView({ shippable: { countries: ["EG"], restOfWorld: true } });

    const options = within(field(en.checkout.address.country)).getAllByRole("option");
    expect(options).toHaveLength(COUNTRY_CODES.length);
  });

  it("says the shop ships nowhere yet, and the order button says it again instead of going on", () => {
    renderView({ shippable: { countries: [], restOfWorld: false } });

    expect(screen.getByText(en.checkout.noShippingDestinations)).toBeInTheDocument();
    fireEvent.click(submit());
    expect(screen.getAllByText(en.checkout.noShippingDestinations)).toHaveLength(2);
    expect(completeCheckout).not.toHaveBeenCalled();
  });

  it("fails closed the same way when the list of countries could not be loaded", () => {
    renderView({ shippable: null });

    expect(screen.getByText(en.checkout.noShippingDestinations)).toBeInTheDocument();
    fireEvent.click(submit());
    expect(screen.getAllByText(en.checkout.noShippingDestinations)).toHaveLength(2);
    expect(completeCheckout).not.toHaveBeenCalled();
  });
});

describe("CheckoutView — the billing address takes any country (follow-up to Plan 3C)", () => {
  function openBilling() {
    fireEvent.click(screen.getByRole("radio", { name: en.checkout.differentBilling }));
    const [shippingCountry, billingCountry] = screen.getAllByLabelText(
      en.checkout.address.country,
    ) as HTMLSelectElement[];
    return { shippingCountry, billingCountry };
  }
  const codes = (select: HTMLSelectElement | undefined) =>
    within(select as HTMLSelectElement)
      .getAllByRole("option")
      .map((option) => option.getAttribute("value"));

  it("limits only the shipping country to the shop's zones; billing offers every country", () => {
    renderView();

    const { shippingCountry, billingCountry } = openBilling();

    expect(codes(shippingCountry)).not.toContain("FR");
    expect(codes(shippingCountry)).toHaveLength(SHIPS_TO.countries.length);
    expect(codes(billingCountry)).toHaveLength(COUNTRY_CODES.length);
    expect(codes(billingCountry)).toEqual(expect.arrayContaining(["FR", "JP", "EG"]));
  });

  it("offers every country for billing even when the shop ships nowhere yet", () => {
    renderView({ shippable: { countries: [], restOfWorld: false } });

    const { billingCountry } = openBilling();

    expect(codes(billingCountry)).toHaveLength(COUNTRY_CODES.length);
  });

  it("asks for the billing governorate/region/emirate only for countries with provinces", () => {
    renderView();
    const { billingCountry } = openBilling();

    expect(screen.getAllByLabelText(en.checkout.address.governorate)).toHaveLength(2);
    fireEvent.change(billingCountry as HTMLSelectElement, { target: { value: "SA" } });
    expect(screen.getAllByLabelText(en.checkout.address.region)).toHaveLength(1);
    fireEvent.change(billingCountry as HTMLSelectElement, { target: { value: "FR" } });
    expect(screen.queryAllByLabelText(en.checkout.address.region)).toHaveLength(0);
    expect(screen.getAllByLabelText(en.checkout.address.governorate)).toHaveLength(1);
  });

  it("sends a billing address in a country the shop does not ship to, without a province", async () => {
    renderView();
    fillEverything();
    const { billingCountry } = openBilling();
    fireEvent.change(billingCountry as HTMLSelectElement, { target: { value: "FR" } });
    const [, billingLine1] = screen.getAllByLabelText(en.checkout.address.line1);
    const [, billingCity] = screen.getAllByLabelText(en.checkout.address.city);
    fireEvent.change(billingLine1 as HTMLInputElement, { target: { value: "1 Rue de Paris" } });
    fireEvent.change(billingCity as HTMLInputElement, { target: { value: "Paris" } });

    fireEvent.click(submit());

    await waitFor(() => expect(setBillingAddress).toHaveBeenCalled(), { timeout: 5000 });
    const sent = setBillingAddress.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(sent).toMatchObject({ country: "FR", city: "Paris" });
    expect(sent).not.toHaveProperty("province");
  });

  it("does not submit a billing address in Egypt/Saudi Arabia/the UAE until its province is chosen", async () => {
    renderView();
    fillEverything();
    openBilling();
    const [, billingLine1] = screen.getAllByLabelText(en.checkout.address.line1);
    const [, billingCity] = screen.getAllByLabelText(en.checkout.address.city);
    fireEvent.change(billingLine1 as HTMLInputElement, { target: { value: "9 Bill St" } });
    fireEvent.change(billingCity as HTMLInputElement, { target: { value: "Giza" } });

    fireEvent.click(submit());
    await new Promise((resolve) => setTimeout(resolve, 800));

    expect(setBillingAddress).not.toHaveBeenCalled();
  });

  it("shows a saved billing country the shop does not ship to as selected", () => {
    renderView({
      session: session({
        contactEmail: "guest@example.com",
        shippingAddress: saved,
        billingAddress: {
          ...saved,
          line1: "1 Rue de Paris",
          city: "Paris",
          country: "FR",
          province: null,
        },
      }),
    });

    const [, billingCountry] = screen.getAllByLabelText(
      en.checkout.address.country,
    ) as HTMLSelectElement[];
    expect(billingCountry?.value).toBe("FR");
  });
});

describe("CheckoutView — the province (Plan 3C)", () => {
  it("asks for the governorate of Egypt, from the region data, and requires it", () => {
    renderView();

    const select = field(en.checkout.address.governorate);
    expect(select.tagName).toBe("SELECT");
    expect(select).toBeRequired();
    const names = within(select)
      .getAllByRole("option")
      .map((option) => option.textContent);
    expect(names).toEqual(expect.arrayContaining(["Cairo", "Giza"]));
    expect(within(select).getByRole("option", { name: "Cairo" })).toHaveValue("EG-C");
  });

  it("calls it a region for Saudi Arabia and an emirate for the UAE, and drops it for countries without data", () => {
    renderView();

    fireEvent.change(field(en.checkout.address.country), { target: { value: "SA" } });
    expect(field(en.checkout.address.region).tagName).toBe("SELECT");
    fireEvent.change(field(en.checkout.address.country), { target: { value: "AE" } });
    expect(field(en.checkout.address.emirate).tagName).toBe("SELECT");
    fireEvent.change(field(en.checkout.address.country), { target: { value: "US" } });
    for (const label of ["governorate", "region", "emirate"] as const) {
      expect(screen.queryByLabelText(en.checkout.address[label])).not.toBeInTheDocument();
    }
  });

  it("forgets the chosen province when the country changes", () => {
    renderView();
    type(en.checkout.address.governorate, "EG-GZ");

    fireEvent.change(field(en.checkout.address.country), { target: { value: "SA" } });

    expect(field(en.checkout.address.region).value).toBe("");
  });

  it("is named in Arabic on an Arabic page", () => {
    renderView({ locale: "ar" });

    const select = screen.getByLabelText(ar.checkout.address.governorate);
    expect(within(select).getByRole("option", { name: "القاهرة" })).toHaveValue("EG-C");
  });

  it("does not save or quote the address until the province is chosen", async () => {
    renderView();
    fillEverything({ province: "" });

    fireEvent.blur(field(en.checkout.address.phone));
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(setShippingAddress).not.toHaveBeenCalled();

    type(en.checkout.address.governorate, "EG-GZ");
    fireEvent.blur(field(en.checkout.address.phone));
    await waitFor(() => expect(setShippingAddress).toHaveBeenCalled(), { timeout: 3000 });
    expect(setShippingAddress).toHaveBeenCalledWith(
      "checkout-1",
      expect.objectContaining({ country: "EG", province: "EG-GZ" }),
    );
  });

  it("sends no province for a country without province data", async () => {
    renderView();
    fillEverything({ province: "" });
    fireEvent.change(field(en.checkout.address.country), { target: { value: "US" } });

    fireEvent.blur(field(en.checkout.address.phone));
    await waitFor(() => expect(setShippingAddress).toHaveBeenCalled(), { timeout: 3000 });
    const sent = setShippingAddress.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(sent.country).toBe("US");
    expect(sent).not.toHaveProperty("province");
  });
});

describe("CheckoutView — the shop's rates (Plan 3C)", () => {
  it("lists each rate by the merchant's name, with its description and its price", async () => {
    renderView();
    fillEverything();
    fireEvent.blur(field(en.checkout.address.phone));

    const express = await screen.findByRole("radio", { name: EXPRESS }, { timeout: 3000 });
    expect(express).toHaveAccessibleName(expect.stringContaining("1-2 days"));
    expect(express).toHaveAccessibleName(expect.stringMatching(/15/));
    expect(selectShipping).toHaveBeenCalledWith("checkout-1", "rate-standard");
  });

  it("shows Free for a rate that costs nothing", async () => {
    requestShippingQuote.mockResolvedValue({
      ok: true,
      checkoutSessionId: "checkout-1",
      quotes: [{ method: "rate-free", name: "Free over 1000", rateAmountMinor: 0 }],
    });
    renderView();
    fillEverything();
    fireEvent.blur(field(en.checkout.address.phone));

    const free = await screen.findByRole("radio", { name: /Free over 1000/ }, { timeout: 3000 });
    expect(free).toHaveAccessibleName(expect.stringContaining(en.checkout.summary.free));
  });

  it("says shipping is not available, and the order button says it again, when no rate fits the address", async () => {
    requestShippingQuote.mockResolvedValue({
      ok: true,
      checkoutSessionId: "checkout-1",
      quotes: [],
    });
    renderView();
    fillEverything();
    fireEvent.blur(field(en.checkout.address.phone));

    expect(
      await screen.findByText(en.checkout.noShippingRates, {}, { timeout: 3000 }),
    ).toBeInTheDocument();
    fireEvent.click(submit());
    expect(screen.getAllByText(en.checkout.noShippingRates)).toHaveLength(2);
    expect(completeCheckout).not.toHaveBeenCalled();
  });
});

describe("CheckoutView — taxes in the summary (Plan 3C)", () => {
  const withTotals = (totals: NonNullable<CheckoutSessionSummary["totals"]>) =>
    session({
      contactEmail: "guest@example.com",
      shippingAddress: saved,
      selectedShippingMethod: "rate-standard",
      totals,
    });

  it("says how much of the total is tax when the prices already include it", () => {
    renderView({
      session: withTotals({
        subtotalMinor: 24000,
        shippingMinor: 500,
        taxMinor: 2987,
        grandTotalMinor: 24500,
        taxIncluded: true,
      }),
    });

    const summary = screen.getByRole("complementary");
    expect(within(summary).getByText(/Including .*29\.87.* in taxes/)).toBeInTheDocument();
    expect(within(summary).queryByText(en.checkout.summary.taxes)).toBeNull();
  });

  it("shows a Taxes line when the tax is added on top", () => {
    renderView({
      session: withTotals({
        subtotalMinor: 24000,
        shippingMinor: 500,
        taxMinor: 3430,
        grandTotalMinor: 27930,
        taxIncluded: false,
      }),
    });

    const summary = screen.getByRole("complementary");
    expect(within(summary).getByText(en.checkout.summary.taxes)).toBeInTheDocument();
    expect(within(summary).queryByText(/Including/)).toBeNull();
  });

  it("shows nothing about tax when there is none", () => {
    renderView({
      session: withTotals({
        subtotalMinor: 24000,
        shippingMinor: 500,
        taxMinor: 0,
        grandTotalMinor: 24500,
        taxIncluded: false,
      }),
    });

    const summary = screen.getByRole("complementary");
    expect(within(summary).queryByText(en.checkout.summary.taxes)).toBeNull();
    expect(within(summary).queryByText(/Including/)).toBeNull();
  });
});

describe("CheckoutView on an invoice checkout (order operations Part 4, spec §4.10)", () => {
  const ADDRESS = {
    name: "Mona Ali",
    phone: "01001234567",
    line1: "5 Nile St",
    city: "Cairo",
    postalCode: "",
    country: "EG",
    province: "EG-C",
  };
  const draftSession = session({
    shippingAddress: ADDRESS,
    billingAddress: ADDRESS,
    contactEmail: "sara@example.com",
    selectedShippingMethod: "draft",
    totals: {
      subtotalMinor: 50000,
      shippingMinor: 4000,
      taxMinor: 0,
      grandTotalMinor: 49000,
      taxIncluded: true,
      shippingName: "Courier",
      discountMinor: 5000,
    },
    draftInvoice: { draftNumber: "D3" },
    discount: {
      codes: [],
      applied: [{ title: "Loyal customer", code: null, discountClass: "order", amountMinor: 5000 }],
    },
  });

  /** Money as the page prints it (Intl puts a no-break space after the code). */
  const money = (minor: number): string => formatCurrency("en", minor, "EGP").replace(/\s+/g, " ");

  /** Lets the mount effects (and anything they started) run before a "never called" assertion. */
  async function settled(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("shows the invoice badge, the fixed shipping and the draft's discount, with no shipping choice", async () => {
    renderView({ session: draftSession, paymentMethods: ["cod"] });
    await screen.findByText(en.checkout.fixedShippingHint);
    await settled();

    expect(screen.getByText(/^Invoice/).textContent).toBe("Invoice #D3");
    expect(screen.queryByRole("radio", { name: STANDARD })).toBeNull();
    expect(screen.queryByRole("radio", { name: /Courier/ })).toBeNull();
    expect(screen.getAllByText(/Courier/).length).toBeGreaterThan(0);
    const discountRows = screen.getAllByText("Loyal customer");
    expect(discountRows.length).toBeGreaterThan(0);
    expect(discountRows[0]?.closest("div")?.textContent?.replace(/\s+/g, " ")).toContain(
      `−${money(5000)}`,
    );
    expect(screen.queryByLabelText(/discount code|gift card/i)).toBeNull();
    expect(requestShippingQuote).not.toHaveBeenCalled();
    expect(selectShipping).not.toHaveBeenCalled();
  });

  it("shows the server's total even when no shipping method id is selected", async () => {
    renderView({
      session: { ...draftSession, selectedShippingMethod: null },
      paymentMethods: ["cod"],
    });
    await settled();
    const totals = Array.from(document.querySelectorAll("dd")).filter((dd) =>
      dd.textContent?.replace(/\s+/g, " ").includes(money(49000)),
    );
    expect(totals.length).toBeGreaterThan(0);
    expect(screen.getAllByText(en.checkout.summary.shipping).length).toBeGreaterThan(0);
  });

  it("falls back to a localised 'Discount' label when the merchant gave the discount no name", async () => {
    renderView({
      session: {
        ...draftSession,
        discount: {
          codes: [],
          applied: [
            { title: "Custom discount", code: null, discountClass: "order", amountMinor: 5000 },
          ],
        },
      },
      paymentMethods: ["cod"],
    });
    await settled();
    expect(screen.getAllByText(en.checkout.summary.discount).length).toBeGreaterThan(0);
    expect(screen.queryByText("Custom discount")).toBeNull();
  });

  it("isolates the draft number inside the Arabic sentence", async () => {
    renderView({ session: draftSession, paymentMethods: ["cod"], locale: "ar" });
    await settled();
    expect(screen.getByText("#D3").tagName).toBe("BDI");
    expect(screen.getByText(/^فاتورة/).textContent).toBe("فاتورة #D3");
    expect(screen.getByText(ar.checkout.fixedShippingHint)).toBeInTheDocument();
  });

  it("placing the order never quotes or selects shipping", async () => {
    renderView({ session: draftSession, paymentMethods: ["cod"] });
    fireEvent.click(screen.getByRole("button", { name: en.checkout.completeOrder }));
    await waitFor(() => expect(completeCheckout).toHaveBeenCalled());
    expect(requestShippingQuote).not.toHaveBeenCalled();
    expect(selectShipping).not.toHaveBeenCalled();
    expect(calls).toEqual([
      "setBillingAddress",
      "selectPayment",
      "requestTax",
      "recalculate",
      "completeCheckout",
      "initiatePayment",
    ]);
  });

  it("shows the merchant's fixed shipping price in the shipping section and the summary (T10 M2)", async () => {
    renderView({ session: draftSession, paymentMethods: ["cod"] });
    await settled();
    const hint = screen.getByText(en.checkout.fixedShippingHint);
    const fixedRow = hint.previousElementSibling;
    expect(fixedRow?.textContent?.replace(/\s+/g, " ")).toContain("Courier");
    expect(fixedRow?.textContent?.replace(/\s+/g, " ")).toContain(money(4000));
    const summaryRows = Array.from(document.querySelectorAll("dl > div")).filter(
      (row) => row.querySelector("dt")?.textContent === en.checkout.summary.shipping,
    );
    expect(summaryRows.length).toBeGreaterThan(0);
    for (const row of summaryRows) {
      expect(row.querySelector("dd")?.textContent?.replace(/\s+/g, " ")).toBe(money(4000));
    }
  });

  it("free shipping the server named in English reads 'Shipping — Free' in the shopper's language (M-2)", async () => {
    const free = {
      ...draftSession,
      totals: { ...draftSession.totals!, shippingMinor: 0, shippingName: "Free shipping" },
    };
    renderView({ session: free, paymentMethods: ["cod"], locale: "ar" });
    await settled();
    expect(screen.queryByText("Free shipping")).toBeNull();
    const fixedRow = screen.getByText(ar.checkout.fixedShippingHint).previousElementSibling;
    expect(fixedRow?.textContent).toContain(ar.checkout.summary.shipping);
    expect(fixedRow?.textContent).toContain(ar.checkout.summary.free);
  });

  it("keeps a free shipping name the merchant gave in their own words (M-2)", async () => {
    const named = {
      ...draftSession,
      totals: { ...draftSession.totals!, shippingMinor: 0, shippingName: "شحن مجاني" },
    };
    renderView({ session: named, paymentMethods: ["cod"], locale: "ar" });
    await settled();
    expect(screen.getAllByText("شحن مجاني").length).toBeGreaterThan(0);
  });

  it.each([
    ["the shop's zones name another country", { countries: ["SA"], restOfWorld: false }],
    ["the shop's zones name no destination", { countries: [], restOfWorld: false }],
  ])(
    "shows the draft's own country when %s (T10 M1)",
    async (_case, shippable: ShippableCountries) => {
      renderView({ session: draftSession, paymentMethods: ["cod"], shippable });
      await settled();
      const select = field(en.checkout.address.country) as unknown as HTMLSelectElement;
      expect(select.value).toBe("EG");
      expect(select.selectedOptions[0]?.textContent).toBe(countryName("EG", "en"));
    },
  );

  it("names the draft's out-of-zone country in Arabic too (T10 M1)", async () => {
    renderView({
      session: draftSession,
      paymentMethods: ["cod"],
      shippable: { countries: ["SA"], restOfWorld: false },
      locale: "ar",
    });
    await settled();
    const select = field(ar.checkout.address.country) as unknown as HTMLSelectElement;
    expect(select.value).toBe("EG");
    expect(select.selectedOptions[0]?.textContent).toBe(countryName("EG", "ar"));
  });

  it("a corrected address is saved (tax follows it) but still never quoted", async () => {
    renderView({ session: draftSession, paymentMethods: ["cod"] });
    type(en.checkout.address.line1, "7 Corniche Rd");
    fireEvent.click(screen.getByRole("button", { name: en.checkout.completeOrder }));
    await waitFor(() => expect(completeCheckout).toHaveBeenCalled());
    expect(setShippingAddress).toHaveBeenCalledWith(
      "checkout-1",
      expect.objectContaining({ line1: "7 Corniche Rd" }),
    );
    expect(requestShippingQuote).not.toHaveBeenCalled();
    expect(selectShipping).not.toHaveBeenCalled();
  });

  it("still lets the shopper complete when the shop's zones name no destination", async () => {
    renderView({
      session: draftSession,
      paymentMethods: ["cod"],
      shippable: { countries: [], restOfWorld: false },
    });
    expect(screen.getByRole("button", { name: en.checkout.completeOrder })).toBeEnabled();
  });

  it("never offers the manual provider, even if the list somehow held it", () => {
    renderView({ session: draftSession, paymentMethods: ["manual", "cod"] });
    expect(screen.queryByRole("radio", { name: "manual" })).toBeNull();
    expect(
      screen.getAllByRole("radio", { name: new RegExp(en.checkout.paymentMethod.cod) }),
    ).toHaveLength(1);
  });

  it("maps DRAFT_LOCKED to a calm message with no way back to a cart", async () => {
    completeCheckout.mockResolvedValue({ ok: false, reason: "draft-locked" });
    renderView({ session: draftSession, paymentMethods: ["cod"] });
    fireEvent.click(screen.getByRole("button", { name: en.checkout.completeOrder }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(en.checkout.draftLockedBody);
    expect(within(alert).queryByRole("link")).toBeNull();
    expect(initiatePayment).not.toHaveBeenCalled();
  });

  it("out of stock on an invoice does not send the shopper to a cart they do not have", async () => {
    completeCheckout.mockResolvedValue({ ok: false, reason: "out-of-stock" });
    renderView({ session: draftSession, paymentMethods: ["cod"] });
    fireEvent.click(screen.getByRole("button", { name: en.checkout.completeOrder }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(en.checkout.invoiceOutOfStock);
    expect(within(alert).queryByRole("link")).toBeNull();
  });

  it("an ordinary checkout is untouched: no badge, no discount row, shipping still quoted", async () => {
    renderView({
      session: session({ contactEmail: "guest@example.com", shippingAddress: saved }),
    });
    expect(await screen.findByRole("radio", { name: STANDARD })).toBeInTheDocument();
    expect(screen.queryByText(en.checkout.fixedShippingHint)).toBeNull();
    expect(screen.queryByText(/^Invoice/)).toBeNull();
  });
});

describe("CheckoutView — discount code field, chips and totals (Discounts Part 3)", () => {
  const inSummary = () => within(screen.getByRole("complementary"));
  const codeField = () =>
    inSummary().getByLabelText(en.checkout.discount.label) as HTMLInputElement;
  const applyButton = () => inSummary().getByRole("button", { name: en.checkout.discount.apply });

  function discounted(
    discount: NonNullable<CheckoutSessionSummary["discount"]>,
    totals: CheckoutSessionSummary["totals"] = null,
  ): CheckoutSessionSummary {
    return session({ discount, totals, selectedShippingMethod: totals ? "rate-standard" : null });
  }

  it("applies the trimmed code, then clears the field", async () => {
    renderView();
    expect(applyButton()).toBeDisabled();

    fireEvent.change(codeField(), { target: { value: "  SAVE10 " } });
    expect(applyButton()).toBeEnabled();
    fireEvent.click(applyButton());

    await waitFor(() => expect(applyDiscountCode).toHaveBeenCalledWith("checkout-1", "SAVE10"));
    await waitFor(() => expect(codeField().value).toBe(""));
    expect(inSummary().queryByRole("alert")).toBeNull();
  });

  it("applies the code on Enter without submitting the checkout", async () => {
    renderView();

    fireEvent.change(codeField(), { target: { value: "SAVE10" } });
    fireEvent.keyDown(codeField(), { key: "Enter" });

    await waitFor(() => expect(applyDiscountCode).toHaveBeenCalledWith("checkout-1", "SAVE10"));
    expect(completeCheckout).not.toHaveBeenCalled();
  });

  it("shows the reason's message under the field on a rejection and keeps the typed code", async () => {
    applyDiscountCode.mockResolvedValue({
      ok: false,
      reason: "rejected",
      rejection: "minimum_not_met",
    });
    renderView();

    fireEvent.change(codeField(), { target: { value: "BIG" } });
    fireEvent.click(applyButton());

    const alert = await inSummary().findByRole("alert");
    expect(alert).toHaveTextContent(en.checkout.discount.reasons.minimum_not_met);
    expect(codeField().value).toBe("BIG");
  });

  it("shows the generic message for a reason token it has no copy for", async () => {
    applyDiscountCode.mockResolvedValue({ ok: false, reason: "rejected", rejection: "brand_new" });
    renderView();

    fireEvent.change(codeField(), { target: { value: "X" } });
    fireEvent.click(applyButton());

    expect(await inSummary().findByRole("alert")).toHaveTextContent(
      en.checkout.discount.genericReason,
    );
  });

  it("falls back to the existing error banner on any other failure", async () => {
    applyDiscountCode.mockResolvedValue({ ok: false, reason: "network" });
    renderView();

    fireEvent.change(codeField(), { target: { value: "X" } });
    fireEvent.click(applyButton());

    expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.networkErrorBody);
    expect(codeField().value).toBe("X");
  });

  it("lists the entered codes as chips and removes one with its x button", async () => {
    renderView({
      session: discounted({
        codes: [
          { code: "SAVE10", applicable: true, reason: null },
          { code: "FREESHIP", applicable: true, reason: null },
        ],
        applied: [],
      }),
    });

    expect(inSummary().getByText("SAVE10")).toBeInTheDocument();
    expect(inSummary().getByText("FREESHIP")).toBeInTheDocument();
    fireEvent.click(inSummary().getByRole("button", { name: "Remove code SAVE10" }));

    await waitFor(() => expect(removeDiscountCode).toHaveBeenCalledWith("checkout-1", "SAVE10"));
  });

  it("shows a code that does not apply muted with its reason, and no discount line for it", () => {
    renderView({
      session: discounted({
        codes: [{ code: "BIG", applicable: false, reason: "minimum_not_met" }],
        applied: [],
      }),
    });

    expect(inSummary().getByText("BIG")).toBeInTheDocument();
    expect(
      inSummary().getByText(`Not applicable: ${en.checkout.discount.reasons.minimum_not_met}`),
    ).toBeInTheDocument();
    expect(inSummary().queryByText(/^−/)).toBeNull();
  });

  it("shows one minus row per product/order discount, a free shipping row and the server's total", () => {
    renderView({
      session: discounted(
        {
          codes: [{ code: "SAVE10", applicable: true, reason: null }],
          applied: [
            { title: "Ten off", code: "SAVE10", discountClass: "order", amountMinor: 2400 },
            { title: "Summer sale", code: null, discountClass: "product", amountMinor: 1000 },
            { title: "Free shipping", code: "SHIP", discountClass: "shipping", amountMinor: 500 },
          ],
        },
        {
          subtotalMinor: 24000,
          shippingMinor: 500,
          taxMinor: 0,
          grandTotalMinor: 20600,
          discountMinor: 3400,
          shippingDiscountMinor: 500,
        },
      ),
    });

    const summary = inSummary();
    const rows = summary.getAllByRole("term").map((term) => term.textContent);
    expect(rows).toEqual(["Subtotal", "SAVE10", "Summer sale", "Shipping", "Total"]);
    expect(summary.getByText("−EGP 24.00", { exact: false })).toBeInTheDocument();
    expect(summary.getByText("−EGP 10.00", { exact: false })).toBeInTheDocument();
    expect(summary.getByText(en.checkout.summary.free)).toBeInTheDocument();
    const totalTerm = summary.getByText("Total", { selector: "dt", exact: true });
    const total = totalTerm.nextElementSibling as HTMLElement;
    expect(total.tagName).toBe("DD");
    expect(total).toBeVisible();
    expect(total).toHaveTextContent(/^EGP 206\.00$/);
    const currency = within(total).getAllByText("EGP", { exact: true });
    expect(currency).toHaveLength(1);
    expect(currency[0]).toHaveClass("text-muted-foreground");
  });

  it("shows the shipping minus a partial shipping discount", () => {
    renderView({
      session: discounted(
        { codes: [], applied: [] },
        {
          subtotalMinor: 24000,
          shippingMinor: 1500,
          taxMinor: 0,
          grandTotalMinor: 24500,
          discountMinor: 0,
          shippingDiscountMinor: 1000,
        },
      ),
    });

    expect(inSummary().queryByText(en.checkout.summary.free)).toBeNull();
    expect(inSummary().getByText("EGP 5.00", { exact: false })).toBeInTheDocument();
  });

  it("shows a status notice, does not navigate and keeps Place order usable when the discounts changed", async () => {
    completeCheckout.mockResolvedValue({ ok: false, reason: "discounts-changed" });
    renderView();
    fillEverything();

    fireEvent.click(submit());

    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent(en.checkout.discountsChanged);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(push).not.toHaveBeenCalled();
    expect(initiatePayment).not.toHaveBeenCalled();
    await waitFor(() => expect(submit()).toBeEnabled());
  });

  describe("placing the order stops when the discounts moved since the shopper looked", () => {
    /** The shopper reviewed EGP 24.00 off the items and EGP 5.00 off the shipping. */
    const reviewed = () =>
      discounted(
        {
          codes: [{ code: "SAVE10", applicable: true, reason: null }],
          applied: [
            { title: "Ten off", code: "SAVE10", discountClass: "order", amountMinor: 2400 },
            { title: "Free shipping", code: "SHIP", discountClass: "shipping", amountMinor: 500 },
          ],
        },
        {
          subtotalMinor: 24000,
          shippingMinor: 500,
          taxMinor: 0,
          grandTotalMinor: 21600,
          discountMinor: 2400,
          shippingDiscountMinor: 500,
        },
      );

    it("does not complete, and shows the notice, when the fresh figures differ", async () => {
      // SAVE10 expired after the shopper saw it: the recalculation dropped it.
      recalculateWith({ order: 0, shipping: 500 });
      renderView({ session: reviewed() });
      fillEverything();

      fireEvent.click(submit());

      const notice = await screen.findByRole("status", {}, { timeout: 5000 });
      expect(notice).toHaveTextContent(en.checkout.discountsChanged);
      expect(calls.slice(-2)).toEqual(["requestTax", "recalculate"]);
      expect(completeCheckout).not.toHaveBeenCalled();
      expect(initiatePayment).not.toHaveBeenCalled();
      expect(push).not.toHaveBeenCalled();
      // The button reads "Processing…" until the transition ends; a slow CI runner needs more than
      // the 1s default to get "Complete order" back.
      await waitFor(() => expect(submit()).toBeEnabled(), { timeout: 5000 });
    });

    it("also stops when only the shipping discount moved", async () => {
      recalculateWith({ order: 2400, shipping: 0 });
      renderView({ session: reviewed() });
      fillEverything();

      fireEvent.click(submit());

      expect(await screen.findByRole("status", {}, { timeout: 5000 })).toHaveTextContent(
        en.checkout.discountsChanged,
      );
      expect(completeCheckout).not.toHaveBeenCalled();
    });

    it("places the order as before when the figures are the ones the shopper saw", async () => {
      recalculateWith({ order: 2400, shipping: 500 });
      renderView({ session: reviewed() });
      fillEverything();

      fireEvent.click(submit());

      await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"), {
        timeout: 5000,
      });
      expect(calls.slice(-4)).toEqual([
        "requestTax",
        "recalculate",
        "completeCheckout",
        "initiatePayment",
      ]);
    });

    it("proceeds when the figures could not be read, leaving the server's check as the backstop", async () => {
      recalculateWith(null);
      renderView({ session: reviewed() });
      fillEverything();

      fireEvent.click(submit());

      await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"), {
        timeout: 5000,
      });
      expect(completeCheckout).toHaveBeenCalledWith("checkout-1", expect.any(String));
    });
  });

  it("clears the discounts-changed notice once a code is applied", async () => {
    completeCheckout.mockResolvedValue({ ok: false, reason: "discounts-changed" });
    renderView();
    fillEverything();
    fireEvent.click(submit());
    expect(await screen.findByRole("status")).toHaveTextContent(en.checkout.discountsChanged);

    fireEvent.change(codeField(), { target: { value: "SAVE10" } });
    fireEvent.click(applyButton());

    await waitFor(() => expect(applyDiscountCode).toHaveBeenCalledWith("checkout-1", "SAVE10"));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("clears the error banner once a code is removed", async () => {
    removeDiscountCode.mockResolvedValueOnce({ ok: false, reason: "network" });
    renderView({
      session: discounted({
        codes: [{ code: "SAVE10", applicable: true, reason: null }],
        applied: [],
      }),
    });
    const remove = () => inSummary().getByRole("button", { name: "Remove code SAVE10" });

    fireEvent.click(remove());
    expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.networkErrorBody);

    await waitFor(() => expect(remove()).toBeEnabled());
    fireEvent.click(remove());

    await waitFor(() => expect(removeDiscountCode).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("lets the browser pick the direction of the field and of each chip, and cuts no paste short", () => {
    renderView({
      locale: "ar",
      session: discounted({
        codes: [{ code: "SAVE10", applicable: true, reason: null }],
        applied: [],
      }),
    });

    const summary = within(screen.getByRole("complementary"));
    const input = summary.getByLabelText(ar.checkout.discount.label);
    expect(input).toHaveAttribute("dir", "auto");
    // A browser would cut a longer paste to a prefix that may be a code of its own.
    expect(input).not.toHaveAttribute("maxlength");
    // <bdi>: an Arabic code and a Latin one each read in their own direction beside the button.
    expect(summary.getByText("SAVE10").tagName).toBe("BDI");
    expect(summary.getByText("SAVE10")).not.toHaveAttribute("dir");
  });

  it("refuses a paste longer than any code on screen and sends nothing; 128 characters are sent", async () => {
    applyDiscountCode.mockResolvedValue({ ok: true, checkoutSessionId: "checkout-1" });
    renderView({ session: discounted({ codes: [], applied: [] }) });
    const paste = (value: string) => {
      fireEvent.change(codeField(), { target: { value } });
      fireEvent.click(applyButton());
    };
    // A code, padded with marks to one character over, then something else.
    const long = `SAVE10${"\u064e".repeat(122)}X`;

    paste(long);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      en.checkout.discount.reasons.not_found,
    );
    expect(codeField()).toHaveValue(long);
    expect(applyDiscountCode).not.toHaveBeenCalled();

    paste(long.slice(0, 128));
    await waitFor(() =>
      expect(applyDiscountCode).toHaveBeenCalledWith("checkout-1", long.slice(0, 128)),
    );
  });

  it("names the chip list, and gives each remove button a 24px hit area", () => {
    renderView({
      session: discounted({
        codes: [{ code: "SAVE10", applicable: true, reason: null }],
        applied: [],
      }),
    });

    expect(inSummary().getByRole("list", { name: "Discount codes" })).toBeInTheDocument();
    expect(inSummary().getByRole("button", { name: "Remove code SAVE10" })).toHaveClass(
      "min-h-6",
      "min-w-6",
    );
  });

  it("says Applying… only while applying, not while a code is being removed", async () => {
    let finish: (result: CheckoutActionResult) => void = () => undefined;
    removeDiscountCode.mockImplementationOnce(
      () =>
        new Promise<CheckoutActionResult>((resolve) => {
          finish = resolve;
        }),
    );
    renderView({
      session: discounted({
        codes: [{ code: "SAVE10", applicable: true, reason: null }],
        applied: [],
      }),
    });
    fireEvent.change(codeField(), { target: { value: "MORE" } });

    fireEvent.click(inSummary().getByRole("button", { name: "Remove code SAVE10" }));

    await waitFor(() => expect(removeDiscountCode).toHaveBeenCalled());
    expect(inSummary().queryByRole("button", { name: en.checkout.discount.applying })).toBeNull();
    expect(applyButton()).toBeDisabled();

    finish(OK);
    await waitFor(() => expect(applyButton()).toBeEnabled());
  });

  it("renders the field and a chip in Arabic", () => {
    renderView({
      locale: "ar",
      session: discounted({
        codes: [{ code: "SAVE10", applicable: true, reason: null }],
        applied: [],
      }),
    });

    const summary = within(screen.getByRole("complementary"));
    expect(summary.getByLabelText(ar.checkout.discount.label)).toBeInTheDocument();
    expect(summary.getByRole("button", { name: ar.checkout.discount.apply })).toBeDisabled();
    expect(summary.getByText("SAVE10")).toBeInTheDocument();
    expect(
      summary.getByRole("button", {
        name: ar.checkout.discount.removeLabel.replace("{code}", "SAVE10"),
      }),
    ).toBeInTheDocument();
  });
});

describe("CheckoutView — messages", () => {
  it("has every checkout key in Arabic too", () => {
    const missing: string[] = [];
    const walk = (reference: unknown, translated: unknown, path: string): void => {
      if (typeof reference === "object" && reference !== null) {
        for (const key of Object.keys(reference)) {
          const next = (translated as Record<string, unknown> | undefined)?.[key];
          if (next === undefined) missing.push(`${path}.${key}`);
          else walk((reference as Record<string, unknown>)[key], next, `${path}.${key}`);
        }
      }
    };
    walk(en.checkout, ar.checkout, "checkout");
    expect(missing).toEqual([]);
  });

  it("keeps the invoice placeholders in both languages (T10 M6: IsolatedText drops a missing one)", () => {
    for (const dictionary of [en, ar]) {
      expect(dictionary.invoice.title).toContain("#{draft}");
      expect(dictionary.checkout.invoiceBadge).toContain("#{draft}");
      expect(dictionary.invoice.fromShop).toContain("{shop}");
      expect(dictionary.recovery.fromShop).toContain("{shop}");
    }
  });

  it("names the province field, the rates and the tax lines in Arabic", () => {
    expect(ar.checkout.address.governorate).toBe("المحافظة");
    expect(ar.checkout.noShippingRates).toBe("الشحن مش متاح للعنوان ده.");
    expect(ar.checkout.summary.free).toBe("مجاني");
    expect(ar.checkout.summary.includingTaxes).toContain("{tax}");
  });
});

/** A promise the test settles by hand: the "server" answering late. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const countOf = (name: string) => calls.filter((call) => call === name).length;

/** Every call that writes to (or re-quotes) the checkout before completion: none may run while a completion is unresolved. */
const PREPARATION_CALLS: ReadonlySet<string> = new Set([
  "setContactEmail",
  "setShippingAddress",
  "requestShippingQuote",
  "selectShipping",
  "setBillingAddress",
  "selectPayment",
  "requestTax",
  "recalculate",
]);
const preparationWrites = () => calls.filter((call) => PREPARATION_CALLS.has(call));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Clicks the submit button once the previous run has finished and given it back. */
async function clickSubmitWhenReady(): Promise<void> {
  await waitFor(() => expect(submit()).toBeEnabled());
  fireEvent.click(submit());
}

describe("CheckoutView — one completion key per attempt, safe retries after a timeout", () => {
  it("a completion that timed out is retried with the SAME key and without repeating the preparation", async () => {
    expect.hasAssertions();
    completeCheckout
      .mockResolvedValueOnce({ ok: false, reason: "network" })
      .mockResolvedValueOnce({ ...OK, cartCount: 0 });
    renderView();
    fillEverything();

    fireEvent.click(submit());
    expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.networkErrorBody);
    const billedBefore = countOf("setBillingAddress");
    const taxedBefore = countOf("requestTax");

    await clickSubmitWhenReady();

    await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"));
    expect(completeCheckout).toHaveBeenCalledTimes(2);
    const [first, second] = completeCheckout.mock.calls;
    expect(first?.[1]).toBe(second?.[1]);
    expect(first?.[1]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    // No contact/address/billing/payment/tax/recalculate write was repeated for the retry.
    expect(countOf("setBillingAddress")).toBe(billedBefore);
    expect(countOf("requestTax")).toBe(taxedBefore);
    expect(initiatePayment).toHaveBeenCalledTimes(1);
  });

  it("deferred server: the first action times out, the retry (same key) meets the in-flight order, exactly one order is created, then payment resumes", async () => {
    expect.hasAssertions();
    // A tiny fake runtime with the real transport's rule: one claim per key; a second request with
    // the key while the first runs is answered 'in flight'; a finished key replays its answer.
    const server = {
      orders: 0,
      inFlight: new Set<string>(),
      finished: new Set<string>(),
      orderPlaced: false,
    };
    const finishServer = (key: string): void => {
      server.inFlight.delete(key);
      server.finished.add(key);
      server.orderPlaced = true;
    };
    const keys: string[] = [];
    completeCheckout.mockImplementation(async (_id, key) => {
      keys.push(key);
      calls.push("completeCheckout");
      if (server.finished.has(key)) return { ...OK, cartCount: 0 }; // replay
      if (server.inFlight.has(key)) return { ok: false, reason: "processing" };
      server.inFlight.add(key);
      server.orders += 1; // the order-creation call of the first request
      return { ok: false, reason: "network" }; // the client gave up; the server is still working
    });
    let polls = 0;
    checkCompletion.mockImplementation(async () => {
      polls += 1;
      if (polls === 2) {
        // The first request finishes between the first and the second look.
        const [key] = keys;
        if (key !== undefined) finishServer(key);
      }
      return server.orderPlaced
        ? { ok: true, completed: true, cartCount: 0 }
        : { ok: true, completed: false };
    });
    renderView();
    fillEverything();

    fireEvent.click(submit());
    expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.networkErrorBody);
    expect(initiatePayment).not.toHaveBeenCalled();

    await clickSubmitWhenReady(); // retry before the server finished

    await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"), {
      timeout: 8000,
    });
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1); // identical key on both attempts
    expect(server.orders).toBe(1); // exactly one order was created
    expect(polls).toBeGreaterThanOrEqual(2);
    expect(countOf("setBillingAddress")).toBe(1); // no preparation replayed
    expect(initiatePayment).toHaveBeenCalledTimes(1); // and the payment resumed after the order
  }, 15_000);

  it("'still processing' keeps Processing and polls; after the limit it shows the network error and the retry reuses the key", async () => {
    expect.hasAssertions();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      completeCheckout.mockResolvedValue({ ok: false, reason: "processing" });
      renderView();
      fillEverything();

      fireEvent.click(submit());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      // Still waiting: Processing, no error, no payment.
      expect(screen.getByRole("button", { name: en.checkout.processing })).toBeDisabled();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(checkCompletion.mock.calls.length).toBeGreaterThan(3);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(25_000);
      });
      expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.networkErrorBody);
      expect(initiatePayment).not.toHaveBeenCalled();

      completeCheckout.mockResolvedValue({ ...OK, cartCount: 0 });
      await clickSubmitWhenReady();
      await waitFor(() => expect(push).toHaveBeenCalled());
      const keys = completeCheckout.mock.calls.map(([, key]) => key);
      expect(keys).toHaveLength(2);
      expect(keys[0]).toBe(keys[1]);
      expect(countOf("setBillingAddress")).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  }, 20_000);

  it("a poll that finds the order carries on to the payment", async () => {
    expect.hasAssertions();
    completeCheckout.mockResolvedValue({ ok: false, reason: "processing" });
    checkCompletion.mockResolvedValue({ ok: true, completed: true, cartCount: 0 });
    renderView();
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"));
    expect(initiatePayment).toHaveBeenCalledTimes(1);
    expect(completeCheckout).toHaveBeenCalledTimes(1);
  });

  it("a definitive refusal ends the attempt: the next completion gets a NEW key", async () => {
    expect.hasAssertions();
    completeCheckout
      .mockResolvedValueOnce({ ok: false, reason: "out-of-stock" })
      .mockResolvedValueOnce({ ...OK, cartCount: 0 });
    renderView();
    fillEverything();

    fireEvent.click(submit());
    expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.outOfStock);
    expect(peekAttemptKey("complete", "checkout-1")).toBeNull();

    await clickSubmitWhenReady();
    await waitFor(() => expect(push).toHaveBeenCalled());
    const [first, second] = completeCheckout.mock.calls;
    expect(first?.[1]).not.toBe(second?.[1]);
    // A refusal needs the checkout changed, so the preparation runs again (the totals may differ).
    expect(countOf("setBillingAddress")).toBe(2);
  });

  it("after a reload, a stored key means 'unresolved': the SAME key is sent to completion first, which replays the order - nothing is prepared", async () => {
    expect.hasAssertions();
    const stored = attemptKey("complete", "checkout-1"); // left by the page load that timed out
    completeCheckout.mockResolvedValue({ ...OK, cartCount: 2 });
    renderView();
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"));
    expect(completeCheckout).toHaveBeenCalledTimes(1);
    expect(completeCheckout).toHaveBeenCalledWith("checkout-1", stored);
    expect(preparationWrites()).toEqual([]);
    expect(initiatePayment).toHaveBeenCalledTimes(1);
  });

  it("after a reload with the order not yet placed, the completion reuses the stored key", async () => {
    expect.hasAssertions();
    const stored = attemptKey("complete", "checkout-1");
    renderView();
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(push).toHaveBeenCalled());
    expect(completeCheckout).toHaveBeenCalledWith("checkout-1", stored);
  });
});

/** A saved, complete shipping address: what a reload finds once an attempt got as far as completion. */
const SAVED_ADDRESS = {
  name: "Mona Ali",
  phone: "01012345678",
  line1: "1 Main St",
  city: "Cairo",
  postalCode: "",
  country: "EG",
  province: "EG-C",
};

describe("CheckoutView — an unresolved completion never lets a preparation write run (review-2 finding 1)", () => {
  it.each([
    ["the status read fails", { ok: false, reason: "network" } as CompletionStatusResult],
    ["the status read says open", { ok: true, completed: false } as CompletionStatusResult],
  ])(
    "reload with a stored key, %s, and the original completion finishes before the retry: same-key completion replays, ZERO preparation writes",
    async (_name, status) => {
      expect.hasAssertions();
      const stored = attemptKey("complete", "checkout-1");
      checkCompletion.mockResolvedValue(status);
      // The original request finished (its order exists): the same key replays the answer.
      completeCheckout.mockResolvedValue({ ...OK, cartCount: 0 });
      renderView();
      fillEverything();

      fireEvent.click(submit());

      await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"));
      expect(completeCheckout).toHaveBeenCalledTimes(1);
      expect(completeCheckout).toHaveBeenCalledWith("checkout-1", stored);
      expect(preparationWrites()).toEqual([]);
      expect(initiatePayment).toHaveBeenCalledTimes(1);
    },
  );

  it("reload while the server is still on the original attempt: 'processing', a failing read is retried, then payment - still no preparation write", async () => {
    expect.hasAssertions();
    const stored = attemptKey("complete", "checkout-1");
    completeCheckout.mockResolvedValue({ ok: false, reason: "processing" });
    checkCompletion
      .mockResolvedValueOnce({ ok: false, reason: "network" })
      .mockResolvedValue({ ok: true, completed: true, cartCount: 0 });
    renderView();
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"), {
      timeout: 8000,
    });
    expect(completeCheckout).toHaveBeenCalledTimes(1);
    expect(completeCheckout).toHaveBeenCalledWith("checkout-1", stored);
    expect(checkCompletion.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(preparationWrites()).toEqual([]);
    expect(initiatePayment).toHaveBeenCalledTimes(1);
  }, 15_000);

  it("a definitive refusal of the stored key's completion clears the key, unlocks the form, and the next attempt prepares with a NEW key", async () => {
    expect.hasAssertions();
    const stored = attemptKey("complete", "checkout-1");
    completeCheckout
      .mockResolvedValueOnce({ ok: false, reason: "out-of-stock" })
      .mockResolvedValueOnce({ ...OK, cartCount: 0 });
    renderView();
    fillEverything();
    expect(screen.getByLabelText(en.checkout.address.line1)).toBeDisabled(); // locked on mount

    fireEvent.click(submit());

    // The mount already shows the "unresolved" banner: wait for the refusal to replace it, not for any alert.
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(en.checkout.outOfStock),
    );
    expect(peekAttemptKey("complete", "checkout-1")).toBeNull();
    expect(preparationWrites()).toEqual([]);
    await waitFor(() => expect(screen.getByLabelText(en.checkout.address.line1)).toBeEnabled());

    await clickSubmitWhenReady();
    await waitFor(() => expect(push).toHaveBeenCalled());
    const [first, second] = completeCheckout.mock.calls;
    expect(first?.[1]).toBe(stored);
    expect(second?.[1]).not.toBe(stored);
    expect(countOf("setBillingAddress")).toBe(1); // the new attempt prepared as usual
  });

  it("while unresolved after a reload: the address fields and the code field are locked, and no blur, quote, contact or code write runs", async () => {
    expect.hasAssertions();
    attemptKey("complete", "checkout-1");
    renderView({
      session: session({
        shippingAddress: SAVED_ADDRESS,
        contactEmail: null,
        discount: { codes: [{ code: "SAVE10", applicable: true, reason: null }], applied: [] },
      } as Partial<CheckoutSessionSummary>),
      accountEmail: "member@example.com",
    });

    const line1 = screen.getByLabelText(en.checkout.address.line1);
    expect(line1).toBeDisabled();
    fireEvent.change(line1, { target: { value: "2 Other St" } });
    fireEvent.blur(line1);
    const summary = within(screen.getByRole("complementary"));
    const codeInput = summary.getByLabelText(en.checkout.discount.label);
    fireEvent.change(codeInput, { target: { value: "MORE" } });
    expect(summary.getByRole("button", { name: en.checkout.discount.apply })).toBeDisabled();
    fireEvent.keyDown(codeInput, { key: "Enter" });
    expect(summary.getByRole("button", { name: "Remove code SAVE10" })).toBeDisabled();
    await act(async () => {
      await sleep(900); // past the address sync delay
    });

    expect(preparationWrites()).toEqual([]);
    expect(applyDiscountCode).not.toHaveBeenCalled();
    expect(removeDiscountCode).not.toHaveBeenCalled();
  });

  it("while a completion is in flight in this form, an address edit is not saved (it would invalidate the original's session save)", async () => {
    expect.hasAssertions();
    const completion = deferred<CompleteCheckoutResult>();
    completeCheckout.mockImplementationOnce(async () => {
      calls.push("completeCheckout");
      return completion.promise;
    });
    renderView();
    fillEverything();

    fireEvent.click(submit());
    await waitFor(() => expect(completeCheckout).toHaveBeenCalledTimes(1));
    const savesBefore = countOf("setShippingAddress");
    const line1 = screen.getByLabelText(en.checkout.address.line1);
    expect(line1).toBeDisabled();
    fireEvent.change(line1, { target: { value: "2 Other St" } });
    fireEvent.blur(line1);
    await act(async () => {
      await sleep(900);
    });

    expect(countOf("setShippingAddress")).toBe(savesBefore);
    await act(async () => {
      completion.resolve({ ...OK, cartCount: 0 });
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"));
    expect(countOf("setShippingAddress")).toBe(savesBefore);
  });

  it("after an unknown outcome in the same form the controls stay locked: no address save, no shipping selection, until a refusal", async () => {
    expect.hasAssertions();
    completeCheckout
      .mockResolvedValueOnce({ ok: false, reason: "network" })
      .mockResolvedValueOnce({ ok: false, reason: "out-of-stock" });
    renderView();
    fillEverything();

    fireEvent.click(submit());
    expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.networkErrorBody);
    const writesBefore = preparationWrites().length;
    const line1 = screen.getByLabelText(en.checkout.address.line1);
    expect(line1).toBeDisabled();
    expect(screen.getByRole("radio", { name: EXPRESS })).toBeDisabled();
    fireEvent.change(line1, { target: { value: "2 Other St" } });
    fireEvent.blur(line1);
    fireEvent.click(screen.getByRole("radio", { name: EXPRESS }));
    await act(async () => {
      await sleep(900);
    });
    expect(preparationWrites()).toHaveLength(writesBefore);

    await clickSubmitWhenReady(); // same key; refused definitively
    await waitFor(() => expect(screen.getByLabelText(en.checkout.address.line1)).toBeEnabled());
    expect(preparationWrites()).toHaveLength(writesBefore);
  });
});

describe("CheckoutView — the completed phase and a payment-only retry (one mounted form)", () => {
  it("keeps Processing while the payment opens (no Pay now flash), then offers a payment-only retry that never repeats the order", async () => {
    expect.hasAssertions();
    const firstPayment = deferred<PaymentInitiationResult>();
    initiatePayment
      .mockImplementationOnce(async () => {
        calls.push("initiatePayment");
        return firstPayment.promise;
      })
      .mockImplementationOnce(async () => {
        calls.push("initiatePayment");
        return { ok: true, next: "confirmation" };
      });
    renderView();
    fillEverything();

    fireEvent.click(submit());
    await waitFor(() => expect(initiatePayment).toHaveBeenCalledTimes(1));
    // The order is placed and the payment is opening: still Processing, no Pay now.
    expect(screen.getByRole("button", { name: en.checkout.processing })).toBeDisabled();
    expect(screen.queryByRole("button", { name: en.checkout.paymentPayNow })).toBeNull();

    await act(async () => {
      firstPayment.resolve({ ok: false, reason: "network" });
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.paymentOpenError);
    const payNow = await screen.findByRole("button", { name: en.checkout.paymentPayNow });
    await waitFor(() => expect(payNow).toBeEnabled());
    const before = [...calls];

    fireEvent.click(payNow);

    await waitFor(() => expect(push).toHaveBeenCalledWith("/checkout/confirmation/checkout-1"));
    // Only the payment ran again: no contact/address/billing/tax/recalculate/completion.
    expect(calls.slice(before.length)).toEqual(["initiatePayment"]);
    expect(completeCheckout).toHaveBeenCalledTimes(1);
    expect(countOf("setBillingAddress")).toBe(1);
  });

  it("the payment retry sends the same payment key (a lost response is replayed, not a second payment)", async () => {
    expect.hasAssertions();
    initiatePayment
      .mockResolvedValueOnce({ ok: false, reason: "network" })
      .mockResolvedValueOnce({ ok: true, next: "redirect", url: "https://pay.example/h/1" });
    renderView();
    fillEverything();

    fireEvent.click(submit());
    expect(await screen.findByRole("alert")).toHaveTextContent(en.checkout.paymentOpenError);
    const payNow = await screen.findByRole("button", { name: en.checkout.paymentPayNow });
    await waitFor(() => expect(payNow).toBeEnabled());
    fireEvent.click(payNow);

    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://pay.example/h/1"));
    const [first, second] = initiatePayment.mock.calls;
    expect(first?.[1]).toBe(second?.[1]);
    expect(first?.[1]).not.toBe(completeCheckout.mock.calls[0]?.[1]); // its own key, not the order's
  });

  it("a payment still being opened ('processing') keeps the key for the retry; a definitive refusal ends it", async () => {
    expect.hasAssertions();
    initiatePayment
      .mockResolvedValueOnce({ ok: false, reason: "processing" })
      .mockResolvedValueOnce({ ok: false, reason: "unavailable" })
      .mockResolvedValueOnce({ ok: true, next: "confirmation" });
    renderView();
    fillEverything();

    fireEvent.click(submit());
    await screen.findByRole("alert");
    const payNow = () => screen.findByRole("button", { name: en.checkout.paymentPayNow });
    await waitFor(async () => expect(await payNow()).toBeEnabled());
    fireEvent.click(await payNow());
    await waitFor(() => expect(initiatePayment).toHaveBeenCalledTimes(2));
    await waitFor(async () => expect(await payNow()).toBeEnabled());
    fireEvent.click(await payNow());

    await waitFor(() => expect(push).toHaveBeenCalled());
    const keys = initiatePayment.mock.calls.map(([, key]) => key);
    expect(keys[0]).toBe(keys[1]); // 'processing' kept it
    expect(keys[2]).not.toBe(keys[1]); // the refusal ended it
  });
});
