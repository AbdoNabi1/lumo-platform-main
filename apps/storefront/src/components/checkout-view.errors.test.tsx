import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { clearAttemptKey, attemptKey } from "@/lib/checkout-attempt-key";
import { en } from "@/messages/en";
import { ar } from "@/messages/ar";
import type { ShippableCountries } from "@/lib/checkout-address";
import type { PublicCheckoutSettings } from "@/lib/checkout-settings-model";
import type { CheckoutSessionSummary } from "@/lib/runtime-api";
import type {
  CheckoutActionResult,
  CompleteCheckoutResult,
  CompletionStatusResult,
  PaymentInitiationResult,
  RecalculateActionResult,
  ShippingQuoteActionResult,
} from "@/app/(store)/checkout/actions";

/**
 * "Complete order" must never be a click with no visible outcome (owner report 2026-12-02):
 * every field that blocks it shows its own message under it, the first one takes focus, and every
 * other blocker shows the top banner. Own mock set, like the other checkout test files.
 */
const SESSION_ID = "00000000-0000-4000-8000-000000000001";

const setContactEmail = vi.fn<(...args: unknown[]) => Promise<CheckoutActionResult>>();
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

vi.mock("@/app/(store)/checkout/actions", () => ({
  setContactEmail: (...args: unknown[]) => setContactEmail(...args),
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
  applyDiscountCode: vi.fn(),
  removeDiscountCode: vi.fn(),
}));

const push = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ push, refresh: vi.fn() }) }));

const { CheckoutView } = await import("./checkout-view");
const { DEFAULT_PUBLIC_CHECKOUT_SETTINGS } = await import("@/lib/checkout-settings-model");

const OK: CheckoutActionResult = { ok: true, checkoutSessionId: SESSION_ID };
const QUOTES = [{ method: "rate-standard", name: "Standard shipping", rateAmountMinor: 500 }];
const SHIPS_TO: ShippableCountries = { countries: ["EG", "SA", "AE", "US"], restOfWorld: false };
const saved = {
  name: "Mona Ali",
  phone: "01012345678",
  line1: "1 Main St",
  city: "Cairo",
  postalCode: "",
  country: "EG",
  province: "EG-C",
};
const scrollIntoView = vi.fn();

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  clearAttemptKey("complete", SESSION_ID);
  clearAttemptKey("payment", SESSION_ID);
  checkCompletion.mockResolvedValue({ ok: true, completed: false });
  window.HTMLElement.prototype.scrollIntoView = scrollIntoView;
  for (const mock of [
    setContactEmail,
    setShippingAddress,
    selectShipping,
    setBillingAddress,
    selectPayment,
    requestTax,
    completeCheckout,
  ]) {
    mock.mockResolvedValue(OK);
  }
  recalculate.mockResolvedValue({
    ok: true,
    checkoutSessionId: SESSION_ID,
    discounts: { order: 0, shipping: 0 },
  });
  requestShippingQuote.mockResolvedValue({
    ok: true,
    checkoutSessionId: SESSION_ID,
    quotes: QUOTES,
  });
  initiatePayment.mockResolvedValue({ ok: true, next: "confirmation" });
});

function session(overrides: Partial<CheckoutSessionSummary> = {}): CheckoutSessionSummary {
  return {
    id: SESSION_ID,
    status: "started",
    currency: "EGP",
    items: [
      {
        productId: "00000000-0000-4000-8000-000000000002",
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

function renderView(
  props: {
    session?: CheckoutSessionSummary;
    paymentMethods?: readonly string[] | null;
    accountEmail?: string | null;
    shippable?: ShippableCountries | null;
    settings?: PublicCheckoutSettings;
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
      paymentMethods={props.paymentMethods === undefined ? ["cod", "stripe"] : props.paymentMethods}
      shippableCountries={props.shippable === undefined ? SHIPS_TO : props.shippable}
      settings={props.settings ?? DEFAULT_PUBLIC_CHECKOUT_SETTINGS}
    />,
  );
}

const settingsWith = (patch: Partial<PublicCheckoutSettings>): PublicCheckoutSettings => ({
  ...DEFAULT_PUBLIC_CHECKOUT_SETTINGS,
  ...patch,
});

const field = (label: string | RegExp) => screen.getByLabelText(label) as HTMLInputElement;
const submit = () => screen.getByRole("button", { name: /Complete order|Pay now/ });
const type = (label: string | RegExp, value: string) =>
  fireEvent.change(field(label), { target: { value } });

/** The first alert inside the form is the top banner (the sections' own notes come after it). */
const banner = () => document.querySelector("form")?.querySelector("[role='alert']") ?? null;

function fillEverything(overrides: Record<string, string> = {}): void {
  const values = {
    email: "guest@example.com",
    name: "Mona Ali",
    line1: "1 Main St",
    city: "Cairo",
    phone: "01012345678",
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

/** The message under a control: found through its `aria-describedby`, and the control is invalid. */
function messageOf(control: HTMLElement): string {
  expect(control).toHaveAttribute("aria-invalid", "true");
  const ids = (control.getAttribute("aria-describedby") ?? "").split(" ");
  const texts = ids.map((id) => document.getElementById(id)?.textContent ?? "");
  return texts.join(" ");
}

describe("Complete order: every missing field says so under itself", () => {
  it("marks every empty required field of an empty checkout, with its own message", () => {
    expect.hasAssertions();
    renderView();

    fireEvent.click(submit());

    expect(messageOf(field(en.checkout.contact.label))).toContain(en.checkout.contact.emailMissing);
    expect(messageOf(field(en.checkout.address.governorate))).toContain(
      en.checkout.address.provinceMissing.governorate,
    );
    expect(messageOf(field(en.checkout.address.name))).toContain(en.checkout.address.nameMissing);
    expect(messageOf(field(en.checkout.address.line1))).toContain(en.checkout.address.line1Missing);
    expect(messageOf(field(en.checkout.address.city))).toContain(en.checkout.address.cityMissing);
    expect(messageOf(field(en.checkout.address.phone))).toContain(en.checkout.address.phoneInvalid);
    // Optional: never marked. The country is chosen already.
    expect(field(en.checkout.address.postalCode)).not.toHaveAttribute("aria-invalid");
    expect(field(en.checkout.address.country)).not.toHaveAttribute("aria-invalid");
    expect(field(en.checkout.address.line2)).not.toHaveAttribute("aria-invalid");
    // Nothing was written: it is a client-side refusal.
    expect(setContactEmail).not.toHaveBeenCalled();
    expect(setShippingAddress).not.toHaveBeenCalled();
    expect(completeCheckout).not.toHaveBeenCalled();
  });

  it("scrolls to and focuses the FIRST invalid field", () => {
    expect.hasAssertions();
    renderView();

    fireEvent.click(submit());

    expect(document.activeElement).toBe(field(en.checkout.contact.label));
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it("commits error descriptions before focusing on every invalid submission", () => {
    expect.hasAssertions();
    renderView();
    const email = field(en.checkout.contact.label);
    const snapshots: { invalid: string | null; ids: string[]; text: string }[] = [];
    email.addEventListener("focus", () => {
      const ids = (email.getAttribute("aria-describedby") ?? "").split(/\s+/);
      snapshots.push({
        invalid: email.getAttribute("aria-invalid"),
        ids,
        text: ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" "),
      });
    });

    fireEvent.click(submit());
    email.blur();
    fireEvent.click(submit());

    expect(snapshots).toHaveLength(2);
    for (const snapshot of snapshots) {
      expect(snapshot.invalid).toBe("true");
      expect(snapshot.ids).toContain("contact-email-error");
      expect(snapshot.text).toContain(en.checkout.contact.emailMissing);
    }
  });

  it("focuses the first invalid field in page order once the email is fine", () => {
    expect.hasAssertions();
    renderView();
    type(en.checkout.contact.label, "guest@example.com");

    fireEvent.click(submit());

    expect(document.activeElement).toBe(field(en.checkout.address.governorate));
  });

  it("submits a server-accepted email with a one-character suffix", async () => {
    expect.hasAssertions();
    renderView();
    fillEverything({ email: "a@b.c" });

    fireEvent.click(submit());

    await waitFor(() => expect(setContactEmail).toHaveBeenCalledWith(SESSION_ID, "a@b.c"));
    await waitFor(() => expect(completeCheckout).toHaveBeenCalled());
  });

  it("says 'enter a valid email' for a typed address that is not one", () => {
    expect.hasAssertions();
    renderView();
    fillEverything({ email: "not-an-email" });

    fireEvent.click(submit());

    expect(messageOf(field(en.checkout.contact.label))).toContain(en.checkout.contact.emailInvalid);
    expect(document.activeElement).toBe(field(en.checkout.contact.label));
    expect(setContactEmail).not.toHaveBeenCalled();
  });

  it("says nothing before the first press, however much is typed or left", () => {
    expect.hasAssertions();
    renderView();
    type(en.checkout.contact.label, "not-an-email");
    fireEvent.blur(field(en.checkout.contact.label));
    type(en.checkout.address.phone, "12ab");
    fireEvent.blur(field(en.checkout.address.phone));

    expect(document.querySelector("[aria-invalid='true']")).toBeNull();
    expect(screen.queryByText(en.checkout.address.line1Missing)).not.toBeInTheDocument();
    expect(screen.queryByText(en.checkout.contact.emailInvalid)).not.toBeInTheDocument();
  });

  it("clears a message as soon as its field becomes valid, and leaves the others", () => {
    expect.hasAssertions();
    renderView();
    fireEvent.click(submit());
    expect(screen.getByText(en.checkout.contact.emailMissing)).toBeInTheDocument();

    type(en.checkout.contact.label, "guest@example.com");
    type(en.checkout.address.line1, "1 Main St");

    expect(screen.queryByText(en.checkout.contact.emailMissing)).not.toBeInTheDocument();
    expect(field(en.checkout.contact.label)).not.toHaveAttribute("aria-invalid");
    expect(screen.queryByText(en.checkout.address.line1Missing)).not.toBeInTheDocument();
    expect(screen.getByText(en.checkout.address.cityMissing)).toBeInTheDocument();
    expect(field(en.checkout.address.city)).toHaveAttribute("aria-invalid", "true");
  });

  it("asks for a country when none is chosen", () => {
    expect.hasAssertions();
    renderView({
      session: session({
        shippingAddress: { ...saved, country: "Atlantis" },
      }),
    });

    fireEvent.click(submit());

    expect(messageOf(field(en.checkout.address.country))).toContain(
      en.checkout.address.countryMissing,
    );
  });

  it("names the field the shop's settings make required, and only those", () => {
    expect.hasAssertions();
    renderView({
      settings: settingsWith({
        nameMode: "optional",
        phoneMode: "optional",
        line2Mode: "required",
      }),
    });
    type(en.checkout.contact.label, "guest@example.com");
    type(en.checkout.address.line1, "1 Main St");
    type(en.checkout.address.city, "Cairo");
    type(en.checkout.address.governorate, "EG-C");

    fireEvent.click(submit());

    expect(field(en.checkout.address.nameOptional)).not.toHaveAttribute("aria-invalid");
    expect(field(en.checkout.address.phoneOptional)).not.toHaveAttribute("aria-invalid");
    expect(messageOf(field(en.checkout.address.line2Required))).toContain(
      en.checkout.address.line2Missing,
    );
    expect(document.activeElement).toBe(field(en.checkout.address.line2Required));
  });

  it("marks a typed phone that is not valid even when the shop does not require one", () => {
    expect.hasAssertions();
    renderView({ settings: settingsWith({ phoneMode: "optional" }) });
    type(en.checkout.contact.label, "guest@example.com");
    type(en.checkout.address.name, "Mona Ali");
    type(en.checkout.address.line1, "1 Main St");
    type(en.checkout.address.city, "Cairo");
    type(en.checkout.address.governorate, "EG-C");
    type(en.checkout.address.phoneOptional, "12ab");

    fireEvent.click(submit());

    expect(messageOf(field(en.checkout.address.phoneOptional))).toContain(
      en.checkout.address.phoneInvalid,
    );
  });

  it("speaks Egyptian Arabic in the arabic storefront", () => {
    expect.hasAssertions();
    renderView({ locale: "ar" });

    fireEvent.click(screen.getByRole("button", { name: ar.checkout.completeOrder }));

    expect(screen.getByText(ar.checkout.contact.emailMissing)).toBeInTheDocument();
    expect(screen.getByText(ar.checkout.address.provinceMissing.governorate)).toBeInTheDocument();
    expect(screen.getByText(ar.checkout.address.line1Missing)).toBeInTheDocument();
    expect(screen.getByText(ar.checkout.address.cityMissing)).toBeInTheDocument();
    expect(screen.getByText(ar.checkout.address.nameMissing)).toBeInTheDocument();
  });
});

describe("Complete order: a different billing address is checked too", () => {
  function openBilling(): void {
    fireEvent.click(screen.getByRole("radio", { name: en.checkout.differentBilling }));
  }

  it("marks the billing fields that are empty, and focuses the first one", () => {
    expect.hasAssertions();
    renderView();
    fillEverything();
    openBilling();

    fireEvent.click(submit());

    const [, billingLine1] = screen.getAllByLabelText(en.checkout.address.line1);
    const [, billingCity] = screen.getAllByLabelText(en.checkout.address.city);
    const [, billingProvince] = screen.getAllByLabelText(en.checkout.address.governorate);
    expect(messageOf(billingProvince as HTMLElement)).toContain(
      en.checkout.address.provinceMissing.governorate,
    );
    expect(messageOf(billingLine1 as HTMLElement)).toContain(en.checkout.address.line1Missing);
    expect(messageOf(billingCity as HTMLElement)).toContain(en.checkout.address.cityMissing);
    expect(document.activeElement).toBe(billingProvince);
    // The shipping address was fine: it carries no message.
    expect(field(en.checkout.contact.label)).not.toHaveAttribute("aria-invalid");
    expect(setBillingAddress).not.toHaveBeenCalled();
  });

  it("marks a typed billing phone that is not valid", () => {
    expect.hasAssertions();
    renderView();
    fillEverything();
    openBilling();
    const [, billingLine1] = screen.getAllByLabelText(en.checkout.address.line1);
    const [, billingCity] = screen.getAllByLabelText(en.checkout.address.city);
    const [, billingProvince] = screen.getAllByLabelText(en.checkout.address.governorate);
    const billingPhone = field(en.checkout.address.phoneOptional);
    fireEvent.change(billingLine1 as HTMLElement, { target: { value: "9 Bill St" } });
    fireEvent.change(billingCity as HTMLElement, { target: { value: "Giza" } });
    fireEvent.change(billingProvince as HTMLElement, { target: { value: "EG-GZ" } });
    fireEvent.change(billingPhone, { target: { value: "12ab" } });

    fireEvent.click(submit());

    expect(messageOf(billingPhone)).toContain(en.checkout.address.phoneInvalid);
    expect(document.activeElement).toBe(billingPhone);
    expect(setBillingAddress).not.toHaveBeenCalled();
  });
});

/**
 * One row per way "Complete order" can refuse to go on. After the click the message is in the
 * document, and the top banner (where it is not a field message) was scrolled into view.
 */
describe("Complete order: every refusal leaves a visible message", () => {
  const complete = session({
    contactEmail: "guest@example.com",
    shippingAddress: saved,
    selectedShippingMethod: "rate-standard",
  });

  it("empty required fields -> a message under each (branch: contact/shipping validation)", () => {
    expect.hasAssertions();
    renderView();

    fireEvent.click(submit());

    expect(document.body.textContent).toContain(en.checkout.contact.emailMissing);
    expect(document.body.textContent).toContain(en.checkout.address.line1Missing);
  });

  it("the shop ships nowhere -> banner (branch: noDestinations)", () => {
    expect.hasAssertions();
    renderView({ shippable: { countries: [], restOfWorld: false } });
    expect(submit()).not.toBeDisabled();

    fireEvent.click(submit());

    expect(banner()).toHaveTextContent(en.checkout.noShippingDestinations);
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it("the country list could not be loaded -> banner (branch: noDestinations)", () => {
    expect.hasAssertions();
    renderView({ shippable: null });

    fireEvent.click(submit());

    expect(banner()).toHaveTextContent(en.checkout.noShippingDestinations);
  });

  it("the merchant enabled no payment method -> banner (branch: paymentBlocked, empty)", () => {
    expect.hasAssertions();
    renderView({ paymentMethods: [] });
    expect(submit()).not.toBeDisabled();

    fireEvent.click(submit());

    expect(banner()).toHaveTextContent(en.checkout.paymentNoMethods);
    expect(scrollIntoView).toHaveBeenCalled();
  });

  it("the payment methods could not be loaded -> banner (branch: paymentBlocked, null)", () => {
    expect.hasAssertions();
    renderView({ paymentMethods: null });

    fireEvent.click(submit());

    expect(banner()).toHaveTextContent(en.checkout.paymentMethodsUnavailable);
  });

  it("the only provider is the merchant's manual one -> banner (branch: paymentBlocked, none offered)", () => {
    expect.hasAssertions();
    renderView({ paymentMethods: ["manual"] });

    fireEvent.click(submit());

    expect(banner()).toHaveTextContent(en.checkout.paymentNoMethods);
  });

  it("Shipping has no rate for the address -> banner (branch: noRates)", async () => {
    expect.hasAssertions();
    requestShippingQuote.mockResolvedValue({ ok: true, checkoutSessionId: SESSION_ID, quotes: [] });
    renderView({ session: session({ contactEmail: "guest@example.com", shippingAddress: saved }) });
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(1));
    expect(submit()).not.toBeDisabled();

    fireEvent.click(submit());

    expect(banner()).toHaveTextContent(en.checkout.noShippingRates);
    expect(scrollIntoView).toHaveBeenCalled();
    expect(setContactEmail).not.toHaveBeenCalled();
    expect(completeCheckout).not.toHaveBeenCalled();
  });

  it("pressed before the rates came back, and there are none -> banner (branch: prepareOrder, no method)", async () => {
    expect.hasAssertions();
    requestShippingQuote.mockResolvedValue({ ok: true, checkoutSessionId: SESSION_ID, quotes: [] });
    renderView();
    fillEverything();

    fireEvent.click(submit());

    await waitFor(() => expect(banner()).toHaveTextContent(en.checkout.noShippingRates));
    expect(completeCheckout).not.toHaveBeenCalled();
  });

  it("no method is chosen and the rates are not known -> 'Choose a shipping method' (branch: prepareOrder, no method)", async () => {
    expect.hasAssertions();
    requestShippingQuote.mockResolvedValueOnce({ ok: false, reason: "network" });
    renderView({ session: session({ contactEmail: "guest@example.com", shippingAddress: saved }) });
    await waitFor(() => expect(banner()).toHaveTextContent(en.checkout.networkErrorBody));

    fireEvent.click(submit());

    await waitFor(() => expect(banner()).toHaveTextContent(en.checkout.shippingMethodMissing));
    expect(completeCheckout).not.toHaveBeenCalled();
  });

  it("a signed-in account with no email on file -> banner (branch: accountEmail empty)", async () => {
    expect.hasAssertions();
    renderView({ accountEmail: "" });
    await waitFor(() => expect(submit()).not.toBeDisabled());

    fireEvent.click(submit());

    expect(banner()).toHaveTextContent(en.checkout.contact.emailMissing);
  });

  it("a blocker pressed twice scrolls to the banner both times", () => {
    expect.hasAssertions();
    renderView({ paymentMethods: [] });

    fireEvent.click(submit());
    const first = scrollIntoView.mock.calls.length;
    fireEvent.click(submit());

    expect(first).toBeGreaterThan(0);
    expect(scrollIntoView.mock.calls.length).toBeGreaterThan(first);
  });

  it("a stored, unresolved completion that is also blocked says so instead of staying silent", () => {
    expect.hasAssertions();
    attemptKey("complete", SESSION_ID);
    renderView({ session: complete, paymentMethods: [] });

    fireEvent.click(submit());

    expect(banner()).toHaveTextContent(en.checkout.paymentNoMethods);
    expect(completeCheckout).not.toHaveBeenCalled();
  });

  it("a complete, valid checkout still goes through (no message, the order is placed)", async () => {
    expect.hasAssertions();
    renderView({ session: complete });
    await screen.findByRole("radio", { name: /Standard shipping/ });

    fireEvent.click(submit());

    await waitFor(() => expect(completeCheckout).toHaveBeenCalledTimes(1));
    expect(document.querySelector("[aria-invalid='true']")).toBeNull();
  });
});
