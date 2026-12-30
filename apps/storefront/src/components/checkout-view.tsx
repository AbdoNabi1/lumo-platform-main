"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useTransition,
  type ReactNode,
} from "react";

import { useRouter } from "next/navigation";
import { Button, Card, CardContent, CardHeader, CardTitle, Input, Label } from "@platform/ui";
import {
  checkCompletion,
  completeCheckout,
  initiatePayment,
  recalculate,
  requestShippingQuote,
  requestTax,
  selectPayment,
  selectShipping,
  setBillingAddress,
  setContactEmail,
  setShippingAddress,
  type CheckoutActionResult,
  type CheckoutFieldError,
  type StockIssue,
} from "@/app/(store)/checkout/actions";
import { hasProvinces, PROVINCES } from "@platform/regions";
import { attemptKey, clearAttemptKey, peekAttemptKey } from "@/lib/checkout-attempt-key";
import {
  countryName,
  countryOptions,
  defaultCountry,
  isCountryCode,
  isValidPhone,
  normalizePhone,
  provinceLabelKey,
  type CountryOption,
  type ShippableCountries,
} from "@/lib/checkout-address";
import {
  DEFAULT_PUBLIC_CHECKOUT_SETTINGS,
  type Line2Mode,
  type PublicCheckoutSettings,
} from "@/lib/checkout-settings-model";
import { markCartWritten, readCartWriteStamp, setCartCountClient } from "@/lib/cart-count";
import { formatCurrency, formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type {
  CheckoutAddressInput,
  CheckoutSessionSummary,
  ShippingQuoteSummary,
} from "@/lib/runtime-api";
import type { Dictionary } from "@/messages/en";
import { IsolatedText } from "./isolated-text";
import { CartFreshness, useCartFreshnessCheck } from "./cart-freshness";
import { CheckoutDiscountCode } from "./checkout-discount-code";
import { LoginRequiredNotice } from "./login-required-notice";
import { CurrencyAmount, OrderSummaryLines, OrderSummaryTotal, SummaryRow } from "./order-summary";

/** `"paymentOpen"` / `"handoff"` only ever follow a PLACED order — see `openPaymentFor`. */
type ErrorReason =
  | "ownership"
  | "validation"
  | "unavailable"
  | "out-of-stock"
  | "cart-conflict"
  | "draft-locked"
  | "discounts-changed"
  | "login-required"
  | "network"
  | "paymentOpen"
  | "handoff"
  // Complete order refused on the page itself, before any call: each says why, in the top banner.
  | "no-destinations"
  | "payments-unavailable"
  | "no-payment-methods"
  | "no-payment"
  | "no-rates"
  | "no-shipping-method"
  | "no-email";

/** Delay after the shopper leaves an address field before the address is saved and quoted. */
const ADDRESS_SYNC_DELAY_MS = 600;

/** Methods with no hosted page: the shopper pays offline, so the button says "Complete order". */
const OFFLINE_METHODS: ReadonlySet<string> = new Set(["cod"]);

const SELECT_CLASS =
  "border-input bg-background text-foreground focus-visible:ring-ring aria-invalid:border-destructive h-10 w-full rounded-md border px-3 text-sm focus-visible:ring-2 focus-visible:outline-none";

/** What the shopper types for one address. Strings only; turned into API input by {@link toInput}. */
interface AddressForm {
  readonly name: string;
  readonly phone: string;
  readonly line1: string;
  readonly line2: string;
  readonly city: string;
  readonly postalCode: string;
  readonly country: string;
  /** ISO 3166-2 code, or "" while none is chosen (and always "" for a country without provinces). */
  readonly province: string;
}

function formFrom(
  address: CheckoutSessionSummary["shippingAddress"],
  defaultCountry: string,
): AddressForm {
  if (address === null) {
    return {
      name: "",
      phone: "",
      line1: "",
      line2: "",
      city: "",
      postalCode: "",
      // A free-text country from before the list existed matches nothing: the shopper must pick.
      country: defaultCountry,
      province: "",
    };
  }
  return {
    name: address.name ?? "",
    phone: address.phone ?? "",
    line1: address.line1,
    line2: address.line2 ?? "",
    city: address.city,
    postalCode: address.postalCode,
    country: isCountryCode(address.country) ? address.country : "",
    province: address.province ?? "",
  };
}

/**
 * The API input for a form. The phone is normalized (Arabic digits, spaces) the way the API will;
 * a blank name or phone is left out, so an optional billing phone is never sent as an empty string.
 */
function toInput(form: AddressForm, line2Hidden = false): CheckoutAddressInput {
  const name = form.name.trim();
  const phone = normalizePhone(form.phone);
  return {
    ...(name === "" ? {} : { name }),
    ...(phone === "" ? {} : { phone }),
    line1: form.line1.trim(),
    // Wave 2a: a shop that hides the second line never receives one (the server drops it as well).
    line2: line2Hidden ? "" : form.line2.trim(),
    city: form.city.trim(),
    postalCode: form.postalCode.trim(),
    country: form.country,
    ...(form.province === "" || !hasProvinces(form.country) ? {} : { province: form.province }),
  };
}

/** What the shop's checkout settings ask of the SHIPPING address (D33: the defaults are today's rules). */
interface ShippingRules {
  readonly nameRequired: boolean;
  readonly phoneRequired: boolean;
  readonly line2: Line2Mode;
}

function shippingRulesFor(settings: PublicCheckoutSettings): ShippingRules {
  return {
    nameRequired: settings.nameMode === "required",
    phoneRequired: settings.phoneMode === "required",
    line2: settings.line2Mode,
  };
}

/** A required phone must be valid; an optional one may be left empty, but a typed one must still be valid. */
function phoneAccepted(raw: string, required: boolean): boolean {
  return required ? isValidPhone(raw) : raw.trim() === "" || isValidPhone(raw);
}

/** The inputs of an address a shopper can leave wrong, in the order they sit on the page. */
type AddressField = "country" | "province" | "name" | "line1" | "line2" | "city" | "phone";

/**
 * What is wrong with an address, in page order: everything the courier needs must be there and the
 * phone valid, and the name and second line too when the shop requires them. The postal code is
 * never required (no setting asks for it).
 */
function addressIssues(form: AddressForm, rules: ShippingRules): readonly AddressField[] {
  const issues: AddressField[] = [];
  if (form.country === "") issues.push("country");
  if (hasProvinces(form.country) && form.province === "") issues.push("province");
  if (rules.nameRequired && form.name.trim() === "") issues.push("name");
  if (form.line1.trim() === "") issues.push("line1");
  if (rules.line2 === "required" && form.line2.trim() === "") issues.push("line2");
  if (form.city.trim() === "") issues.push("city");
  if (!phoneAccepted(form.phone, rules.phoneRequired)) issues.push("phone");
  return issues;
}

/** The shipping address is complete when {@link addressIssues} finds nothing. */
function isShippingComplete(form: AddressForm, rules: ShippingRules): boolean {
  return addressIssues(form, rules).length === 0;
}

/** The shopper-facing sentence for each wrong input of an address (shown under it). */
function issueMessages(
  issues: readonly AddressField[],
  country: string,
  t: Dictionary,
): AddressErrors {
  const messages: { -readonly [K in AddressField]?: string } = {};
  const provinceKey = provinceLabelKey(country);
  for (const issue of issues) {
    if (issue === "country") messages.country = t.checkout.address.countryMissing;
    else if (issue === "province") {
      messages.province = t.checkout.address.provinceMissing[provinceKey ?? "governorate"];
    } else if (issue === "name") messages.name = t.checkout.address.nameMissing;
    else if (issue === "line1") messages.line1 = t.checkout.address.line1Missing;
    else if (issue === "line2") messages.line2 = t.checkout.address.line2Missing;
    else if (issue === "city") messages.city = t.checkout.address.cityMissing;
    else messages.phone = t.checkout.address.phoneInvalid;
  }
  return messages;
}

/** A plain shape check: something, an @, a domain with a dot. The server has the final say. */
const EMAIL_SHAPE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function emailIssue(value: string): "missing" | "invalid" | null {
  if (value === "") return "missing";
  return EMAIL_SHAPE.test(value) ? null : "invalid";
}

/** The billing address: country, address and city (and a province where there are some); name and phone are optional. */
function billingRules(line2Hidden: boolean): ShippingRules {
  return { nameRequired: false, phoneRequired: false, line2: line2Hidden ? "hidden" : "optional" };
}

/** Scrolls an input to the middle of the page and focuses it, so the shopper lands on the first problem. */
function focusField(id: string): void {
  const element = document.getElementById(id);
  if (element === null) return;
  element.scrollIntoView({ behavior: "smooth", block: "center" });
  element.focus({ preventScroll: true });
}

/** The errors whose input the shopper has not touched since: an edit answers the 422 about its own input. */
function keepUnchanged(errors: FieldErrors, previous: AddressForm, next: AddressForm): FieldErrors {
  const kept: { name?: string; phone?: string; line2?: string } = {};
  if (errors.name !== undefined && next.name === previous.name) kept.name = errors.name;
  if (errors.phone !== undefined && next.phone === previous.phone) kept.phone = errors.phone;
  if (errors.line2 !== undefined && next.line2 === previous.line2) kept.line2 = errors.line2;
  return kept;
}

/** The inputs a server 422 can point at, and the shopper-facing words for each (the server's are English). */
type FieldErrors = Readonly<Partial<Record<"name" | "phone" | "line2", string>>>;

/** The sentence shown under each wrong input of one address form (the page's own checks and the server's). */
type AddressErrors = Readonly<Partial<Record<AddressField, string>>>;

function fieldMessages(
  fields: readonly CheckoutFieldError[] | undefined,
  t: Dictionary,
): FieldErrors {
  const messages: { name?: string; phone?: string; line2?: string } = {};
  for (const { field } of fields ?? []) {
    if (field === "name") messages.name = t.checkout.address.nameMissing;
    else if (field === "phone") messages.phone = t.checkout.address.phoneInvalid;
    else if (field === "line2") messages.line2 = t.checkout.address.line2Missing;
  }
  return messages;
}

function signature(form: AddressForm): string {
  return JSON.stringify(toInput(form));
}

/** The merchant fixed an invoice checkout's terms, and there is no cart behind it to go "back" to. */
function errorBody(reason: ErrorReason, t: Dictionary, invoice: boolean): string {
  if (reason === "draft-locked") return t.checkout.draftLockedBody;
  if (invoice && (reason === "ownership" || reason === "unavailable")) {
    return t.checkout.invoiceUnavailableBody;
  }
  if (invoice && reason === "out-of-stock") return t.checkout.invoiceOutOfStock;
  if (reason === "ownership") return t.checkout.ownershipErrorBody;
  if (reason === "validation") return t.checkout.validationErrorBody;
  if (reason === "unavailable") return t.checkout.unavailableErrorBody;
  if (reason === "out-of-stock") return t.checkout.outOfStock;
  if (reason === "cart-conflict") return t.checkout.cartConflict;
  if (reason === "discounts-changed") return t.checkout.discountsChanged;
  if (reason === "login-required") return t.checkout.loginRequired.title;
  if (reason === "paymentOpen") return t.checkout.paymentOpenError;
  if (reason === "handoff") return t.checkout.paymentHandoffError;
  if (reason === "no-destinations") return t.checkout.noShippingDestinations;
  if (reason === "payments-unavailable") return t.checkout.paymentMethodsUnavailable;
  if (reason === "no-payment-methods") return t.checkout.paymentNoMethods;
  if (reason === "no-payment") return t.checkout.paymentMethodMissing;
  if (reason === "no-rates") return t.checkout.noShippingRates;
  if (reason === "no-shipping-method") return t.checkout.shippingMethodMissing;
  if (reason === "no-email") return t.checkout.contact.emailMissing;
  return t.checkout.networkErrorBody;
}

/**
 * Opens the payment for a COMPLETED checkout and follows the outcome the action names. The two
 * success shapes are handled separately on purpose: "confirmation" (offline, i.e. COD) is the
 * order confirmation page, "redirect" is the hosted checkout the shopper must be sent to. A
 * failure here is never "the order failed": the order exists, so the copy says so, and the
 * retry (the placed-order panel) opens the payment without completing anything again.
 */
async function openPaymentFor(
  checkoutSessionId: string,
  handlers: {
    readonly isCurrent?: () => boolean;
    readonly onError: (reason: ErrorReason) => void;
    readonly onRedirect: (url: string) => void;
    readonly onConfirmation: () => void;
  },
): Promise<void> {
  // One key for this checkout's payment, kept across retries (and a reload): when the first call's
  // answer was lost the transport replays it - hosted URL included - and when it is still opening the
  // intent the retry is refused as "processing" instead of creating a second payment.
  if (handlers.isCurrent?.() === false) return;
  const key = attemptKey("payment", checkoutSessionId);
  const opened = await initiatePayment(checkoutSessionId, key);
  if (handlers.isCurrent?.() === false || peekAttemptKey("payment", checkoutSessionId) !== key)
    return;
  if (!opened.ok) {
    // A definitive refusal is replayed under the same key forever, so it ends the attempt; an unknown
    // outcome (no answer, still processing) and a missing handle keep it.
    if (
      opened.reason === "ownership" ||
      opened.reason === "validation" ||
      opened.reason === "unavailable"
    ) {
      clearAttemptKey("payment", checkoutSessionId);
    }
    handlers.onError(opened.reason === "handoff" ? "handoff" : "paymentOpen");
    return;
  }
  if (opened.next === "redirect") {
    handlers.onRedirect(opened.url);
    return;
  }
  handlers.onConfirmation();
}

/** How often, and for how long, the client asks whether a completion it could not see has finished. */
const COMPLETION_POLL_INTERVAL_MS = 1_500;
const COMPLETION_POLL_MAX_MS = 30_000;

/**
 * After an attempt the runtime said it is still working on (`"processing"`): keeps asking the owned
 * checkout until its order appears (`completed`), the checkout stops being the shopper's (`gone`), or
 * the limit passes (`pending` - the caller shows the network error and the retry reuses the key).
 * Only reads: nothing here can place an order.
 */
async function waitForCompletion(
  checkoutSessionId: string,
  isCurrent: () => boolean,
): Promise<
  | { readonly state: "completed"; readonly cartCount: number | null }
  | { readonly state: "pending" | "gone" | "stale" }
> {
  const deadline = Date.now() + COMPLETION_POLL_MAX_MS;
  for (;;) {
    if (!isCurrent()) return { state: "stale" };
    const status = await checkCompletion(checkoutSessionId);
    if (!isCurrent()) return { state: "stale" };
    if (status.ok && status.completed) return { state: "completed", cartCount: status.cartCount };
    if (!status.ok && status.reason === "ownership") return { state: "gone" };
    if (Date.now() >= deadline) return { state: "pending" };
    await new Promise<void>((resolve) => setTimeout(resolve, COMPLETION_POLL_INTERVAL_MS));
  }
}

function ErrorBanner({
  reason,
  t,
  bannerRef,
  invoice = false,
  showRegister = true,
  lines,
  session,
  locale,
}: {
  readonly reason: ErrorReason;
  readonly t: Dictionary;
  readonly bannerRef: React.RefObject<HTMLDivElement | null>;
  readonly invoice?: boolean;
  readonly showRegister?: boolean;
  readonly lines?: readonly StockIssue[];
  readonly session?: CheckoutSessionSummary;
  readonly locale?: Locale;
}) {
  // Wave 2a: the shop only takes orders from signed-in customers; say so, with the way in.
  if (reason === "login-required") {
    return (
      <div ref={bannerRef}>
        <LoginRequiredNotice t={t} showRegister={showRegister} />
      </div>
    );
  }
  return (
    <div
      ref={bannerRef}
      // Changed discounts are news, not a failure: the summary already shows the new total.
      role={reason === "discounts-changed" ? "status" : "alert"}
      className={
        reason === "discounts-changed"
          ? "border-border bg-muted rounded-md border px-3 py-2 text-sm"
          : "border-destructive/40 bg-destructive/10 text-destructive rounded-md border px-3 py-2 text-sm"
      }
    >
      {reason === "out-of-stock" &&
      !invoice &&
      lines !== undefined &&
      session !== undefined &&
      locale !== undefined ? (
        <>
          {t.checkout.stockIssues.intro}
          <ul>
            {lines.map((line, index) => {
              const item = session.items.find(
                (candidate) =>
                  candidate.productId === line.productId &&
                  (candidate.variantId ?? null) === line.variantId,
              );
              const title = line.title?.trim() || item?.title?.trim() || t.cart.productUnavailable;
              const variant = item?.variantTitle?.trim();
              const label = variant ? `${title} (${variant})` : title;
              const template =
                line.available === 0
                  ? t.checkout.stockIssues.lineSoldOut
                  : t.checkout.stockIssues.lineLeft.replace(
                      "{count}",
                      formatNumber(locale, line.available),
                    );
              return (
                <li key={index}>
                  <IsolatedText template={template} token="{title}" value={label} />
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        errorBody(reason, t, invoice)
      )}
      {((reason === "out-of-stock" && !invoice) || reason === "cart-conflict") && (
        <>
          {" "}
          <a href="/cart" className="font-medium underline">
            {reason === "out-of-stock" && lines !== undefined
              ? t.checkout.stockIssues.editCart
              : t.checkout.backToCart}
          </a>
        </>
      )}
    </div>
  );
}

/**
 * Scrolls the error banner into view whenever a new error appears, so a failure at the bottom of a
 * long page is never missed. `again` changes when the SAME error is shown once more (a second press
 * of the button), which must scroll back to it as well.
 */
function useScrollToError(error: ErrorReason | null, again = 0) {
  const bannerRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error !== null) bannerRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [error, again]);
  return bannerRef;
}

/**
 * One-page checkout (Plan 3A): contact, delivery, shipping method, payment and billing on a single
 * page with one button, next to a summary of the order — like Shopify's. `session` is a Server
 * Component prop; every mutating action calls `revalidatePath("/checkout")`, so it refreshes after
 * each call (the same mechanism `cart-view.tsx` relies on). This component never computes a
 * total of its own: the summary shows `session.totals` when the server has them, and only the
 * plain line sums (price × quantity) before that, for display.
 *
 * A placed order (`session.orderRef`) renders only the "Pay now" retry panel: nothing is ever
 * completed twice.
 */
export function CheckoutView({
  session,
  t,
  locale,
  accountEmail = null,
  paymentMethods,
  shippableCountries,
  settings = DEFAULT_PUBLIC_CHECKOUT_SETTINGS,
  renderedStamp,
}: {
  readonly session: CheckoutSessionSummary;
  readonly t: Dictionary;
  readonly locale: Locale;
  /**
   * The cart write stamp this page was rendered under (the page echoes the cookie, like `/cart`).
   * When it is lower than the browser's stamp this render is older than a cart write (an order
   * placed here, then Back): the form is inert and the page refreshes into the real, placed-order
   * state (`CartFreshness`). Left out, nothing is guarded (every existing caller).
   */
  readonly renderedStamp?: number;
  /**
   * Wave 2a: the shop's checkout settings (`GET /public/checkout-settings`, read fresh by the page).
   * Left out, it is the defaults, which are today's form exactly (D33).
   */
  readonly settings?: PublicCheckoutSettings;
  /**
   * The countries the shop's shipping zones cover (`GET /public/shipping/countries`, Plan 3C).
   * `null` means the list could not be loaded; like a shop that ships nowhere yet, it fails closed.
   */
  readonly shippableCountries: ShippableCountries | null;
  /**
   * The signed-in customer's email, resolved SERVER-side from their session (never read from a
   * cookie or typed). When present it is shown as text, applied once, and no field is offered.
   */
  readonly accountEmail?: string | null;
  /**
   * The provider keys the merchant offers (`GET /public/payment-methods`), in the order the API
   * returned them, which carries no priority beyond the first being pre-selected. `null` means the
   * list could not be loaded, `[]` that the merchant enabled nothing; both fail closed.
   */
  readonly paymentMethods: readonly string[] | null;
}) {
  const body =
    session.orderRef !== null ? (
      <PlacedOrderPanel key={session.id} session={session} t={t} renderedStamp={renderedStamp} />
    ) : (
      <CheckoutForm
        key={session.id}
        session={session}
        t={t}
        locale={locale}
        accountEmail={accountEmail}
        paymentMethods={paymentMethods}
        shippableCountries={shippableCountries}
        settings={settings}
        renderedStamp={renderedStamp}
      />
    );
  return renderedStamp === undefined ? (
    body
  ) : (
    <CartFreshness renderedStamp={renderedStamp}>{body}</CartFreshness>
  );
}

function PlacedOrderPanel({
  session,
  t,
  renderedStamp,
}: {
  readonly session: CheckoutSessionSummary;
  readonly t: Dictionary;
  readonly renderedStamp: number | undefined;
}) {
  const router = useRouter();
  const checkFreshness = useCartFreshnessCheck();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const isCurrent = () => {
    if (!mounted.current) return false;
    const current =
      renderedStamp === undefined || renderedStamp >= readCartWriteStamp(document.cookie);
    if (!current) checkFreshness();
    return current;
  };
  const [isPending, startTransition] = useTransition();
  const [error, setError] = useState<ErrorReason | null>(null);
  const [redirecting, setRedirecting] = useState(false);
  const bannerRef = useScrollToError(error);

  function onPayNow(): void {
    if (!isCurrent()) return;
    startTransition(async () => {
      await openPaymentFor(session.id, {
        isCurrent,
        onError: setError,
        onRedirect: (url) => {
          setError(null);
          setRedirecting(true);
          window.location.assign(url);
        },
        onConfirmation: () => {
          setError(null);
          router.push(`/checkout/confirmation/${session.id}`);
        },
      });
    });
  }

  return (
    <Card>
      <CardHeader>
        <h1>
          <CardTitle as="div">{t.checkout.title}</CardTitle>
        </h1>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {error !== null && <ErrorBanner reason={error} t={t} bannerRef={bannerRef} />}
        {redirecting ? (
          <p className="text-muted-foreground text-sm">{t.checkout.paymentRedirecting}</p>
        ) : (
          <Button
            type="button"
            disabled={isPending}
            loading={isPending}
            className="self-start"
            onClick={onPayNow}
          >
            {t.checkout.paymentPayNow}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}

function CheckoutForm({
  session,
  t,
  locale,
  accountEmail,
  paymentMethods,
  shippableCountries,
  settings,
  renderedStamp,
}: {
  readonly session: CheckoutSessionSummary;
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly accountEmail: string | null;
  readonly paymentMethods: readonly string[] | null;
  readonly shippableCountries: ShippableCountries | null;
  readonly settings: PublicCheckoutSettings;
  readonly renderedStamp: number | undefined;
}) {
  const router = useRouter();
  const checkFreshness = useCartFreshnessCheck();
  const ownPlacedStamp = useRef<number | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    const onPageShow = () => {
      ownPlacedStamp.current = null;
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);
  const isCurrent = useCallback(() => {
    if (!mounted.current) return false;
    const current =
      renderedStamp === undefined ||
      Math.max(renderedStamp, ownPlacedStamp.current ?? 0) >= readCartWriteStamp(document.cookie);
    if (!current) checkFreshness();
    return current;
  }, [renderedStamp, checkFreshness]);
  const rules = shippingRulesFor(settings);
  const line2Hidden = settings.line2Mode === "hidden";
  // Marketing consent: asked only when the shop chose to; never ticked for the shopper unless it chose "preselect".
  const marketingShown = settings.marketingEmailPrompt !== "hidden";
  const [marketing, setMarketing] = useState(settings.marketingEmailPrompt === "preselect");
  // Part 4: the merchant fixed this checkout's discount and shipping — shown, never quoted or chosen.
  const draftMode = session.draftInvoice != null;
  const countries = useMemo(
    () => countryOptions(shippableCountries, locale),
    [shippableCountries, locale],
  );
  const initialCountry = defaultCountry(countries);
  // Only the SHIPPING address is limited to the shop's zones. A billing address can be anywhere
  // (the cardholder's), so it offers every country, like Shopify.
  const billingCountries = useMemo(
    () => countryOptions({ countries: [], restOfWorld: true }, locale),
    [locale],
  );
  const initialBillingCountry = defaultCountry(billingCountries);
  const [isPending, startTransition] = useTransition();
  const [error, setErrorState] = useState<ErrorReason | null>(null);
  const [stockLines, setStockLines] = useState<readonly StockIssue[] | undefined>();
  function setError(reason: ErrorReason | null): void {
    setStockLines(undefined);
    setErrorState(reason);
  }
  // Counts the times the same banner was asked for again, so a second press scrolls back to it.
  const [errorAgain, setErrorAgain] = useState(0);
  const [redirecting, setRedirecting] = useState(false);
  const bannerRef = useScrollToError(error, errorAgain);
  // Set once completion succeeded in THIS mounted form. From then on the order exists: "Complete order"
  // can only mean "open the payment" (a payment-only retry), never contact/address/tax/completion
  // again - the server refuses every one of those on a completed session. A ref for the async flow,
  // state for the button.
  const [placed, setPlaced] = useState(false);
  const placedRef = useRef(false);
  // True while the outcome of the completion call is unknown (no answer, or the runtime said it is
  // still processing): the retry skips straight to completion with the SAME key. A completion key
  // that is stored for this checkout (an earlier page load sent it) means the same thing, whether
  // or not this mount saw the attempt: see `completionUnresolved`.
  const completionUnknownRef = useRef(false);
  // The shopper-facing side of the same facts: the controls that write to the checkout are locked
  // while a completion may still be running (`submitting`), or while its outcome is unresolved.
  const [unresolved, setUnresolved] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const [email, setEmail] = useState(session.contactEmail ?? accountEmail ?? "");
  const [shipping, setShippingState] = useState<AddressForm>(() =>
    formFrom(session.shippingAddress, initialCountry),
  );
  const [billing, setBilling] = useState<AddressForm>(() =>
    formFrom(session.billingAddress, initialBillingCountry),
  );
  const [billingMode, setBillingMode] = useState<"same" | "different">(() =>
    session.billingAddress !== null &&
    session.shippingAddress !== null &&
    signature(formFrom(session.billingAddress, "")) !==
      signature(formFrom(session.shippingAddress, ""))
      ? "different"
      : "same",
  );
  const [quotes, setQuotes] = useState<readonly ShippingQuoteSummary[]>([]);
  // True once Shipping has answered for the address, so "no rates" is told apart from "not asked yet".
  const [quotesLoaded, setQuotesLoaded] = useState(false);
  const [selectedMethod, setSelectedMethodState] = useState<string | null>(
    session.selectedShippingMethod,
  );
  const [paymentChoice, setPaymentChoice] = useState<string | null>(null);
  // True from the first press of Complete order: from then on each input shows what is wrong with
  // it, live (a message goes the moment its input is right). Before it, nothing nags.
  const [attempted, setAttempted] = useState(false);
  const [focusRequest, setFocusRequest] = useState<{ id: string } | null>(null);
  useEffect(() => {
    if (focusRequest !== null) focusField(focusRequest.id);
  }, [focusRequest]);
  /** Wave 2a: what the server's 422 said about the saved address, shown at the input it names. */
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});

  // The address sync runs outside React's render cycle (a timer, a queue), so what it reads lives
  // in refs that the setters below keep current.
  const shippingRef = useRef(shipping);
  const selectedRef = useRef(selectedMethod);
  const contactSetRef = useRef<string | null>(session.contactEmail);
  /** The marketing answer the server last got with the contact step (null: none sent yet). */
  const contactMarketingRef = useRef<boolean | null>(null);
  const lastSavedRef = useRef<string | null>(
    session.shippingAddress === null ? null : signature(formFrom(session.shippingAddress, "")),
  );
  const requestedRef = useRef(0);
  /** How many methods the last quote listed (null: none asked yet, or it failed). */
  const quoteCountRef = useRef<number | null>(null);
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const accountEmailApplied = useRef(false);
  const accountEmailInFlight = useRef(false);
  const [accountEmailRetry, setAccountEmailRetry] = useState(0);
  const initialQuotesRequested = useRef(false);
  const initialQuoteStamp = useRef(renderedStamp);

  function markUnresolved(value: boolean): void {
    completionUnknownRef.current = value;
    setUnresolved(value);
  }

  /**
   * True from the moment this checkout's completion key exists until the completion is resolved
   * (the order is placed, or a definitive refusal ended the attempt). The stored key is the source
   * of truth: it survives a reload, so a new page load starts out unresolved. While it holds, NO
   * write to the checkout may run (address sync, shipping selection, contact, discount codes, any
   * preparation step): such a write bumps the session's version under a completion that may still
   * be running, whose save would then fail and let a retry create a second order. A status read
   * (`checkCompletion`) is never proof that the completion stopped, so it never lifts this.
   */
  function completionUnresolved(): boolean {
    if (placedRef.current) return false;
    return completionUnknownRef.current || peekAttemptKey("complete", session.id) !== null;
  }

  // A key left by an earlier page load: this load starts unresolved (and says so).
  useEffect(() => {
    if (peekAttemptKey("complete", session.id) !== null) {
      completionUnknownRef.current = true;
      setUnresolved(true);
      setError("network");
    }
  }, [session.id]);

  function updateShipping(next: AddressForm): void {
    shippingRef.current = next;
    setShippingState(next);
  }

  function setSelectedMethod(method: string | null): void {
    selectedRef.current = method;
    setSelectedMethodState(method);
  }

  function fail(reason: ErrorReason, lines?: readonly StockIssue[]): false {
    setErrorState(reason);
    setStockLines(lines);
    setErrorAgain((count) => count + 1);
    return false;
  }

  /** A quote came back: show its methods, and remember how many there were. */
  function applyQuotes(list: readonly ShippingQuoteSummary[]): void {
    quoteCountRef.current = list.length;
    setQuotes(list);
    setQuotesLoaded(true);
  }

  /** A refused action: its reason, and the inputs a 422 named. */
  function failFrom(result: Extract<CheckoutActionResult, { readonly ok: false }>): false {
    setFieldErrors(fieldMessages(result.fields, t));
    return fail(result.reason, result.reason === "out-of-stock" ? result.lines : undefined);
  }

  /** Like choosing a shipping method: a change the shopper just made supersedes the old message. */
  function clearError(): void {
    setStockLines(undefined);
    setError(null);
  }

  /** Runs `job` after every earlier job, so address saves and the final submit never overlap. */
  function enqueue<T>(job: () => Promise<T>): Promise<T> {
    const next = queueRef.current.then(job, job);
    queueRef.current = next.catch(() => undefined);
    return next;
  }

  /**
   * Chooses a method from freshly quoted ones: keeps the selected one if it is still offered,
   * otherwise selects the first, then recalculates so the totals follow.
   */
  async function chooseFrom(list: readonly ShippingQuoteSummary[]): Promise<boolean> {
    if (!isCurrent() || placedRef.current || completionUnresolved()) return false;
    const current = selectedRef.current;
    if (current !== null && list.some((quote) => quote.method === current)) return true;
    const first = list[0];
    if (first === undefined) {
      setSelectedMethod(null);
      return true;
    }
    const selected = await selectShipping(session.id, first.method);
    if (!isCurrent() || completionUnresolved()) return false;
    if (!selected.ok) return fail(selected.reason);
    setSelectedMethod(first.method);
    const recalculated = await recalculate(session.id);
    if (!isCurrent() || completionUnresolved()) return false;
    return recalculated.ok ? true : fail(recalculated.reason);
  }

  /**
   * Saves the shipping address when it is complete and differs from what was last saved, quotes
   * it, and picks a method. `seq` names the request: a result whose address was replaced by a
   * newer request is dropped.
   */
  async function syncAddress(seq: number): Promise<boolean> {
    if (!isCurrent()) return false;
    if (placedRef.current) return true; // the order exists: the address is final
    // A completion may still be running: saving now would bump the session under it.
    if (completionUnresolved()) return true;
    const form = shippingRef.current;
    if (!isShippingComplete(form, rules)) return true;
    const sig = signature(form);
    if (sig === lastSavedRef.current) return true;

    const saved = await setShippingAddress(session.id, toInput(form, line2Hidden));
    if (!isCurrent() || completionUnresolved()) return false;
    if (!saved.ok) return seq !== requestedRef.current ? true : failFrom(saved);
    setFieldErrors({});
    lastSavedRef.current = sig;
    // Part 4: the merchant fixed the shipping — save the address (tax follows it), never quote.
    if (draftMode) return true;

    const quoted = await requestShippingQuote(session.id);
    if (!isCurrent() || completionUnresolved()) return false;
    if (seq !== requestedRef.current) return true;
    if (!quoted.ok) return fail(quoted.reason);
    applyQuotes(quoted.quotes);
    return chooseFrom(quoted.quotes);
  }

  function requestSync(): Promise<boolean> {
    const seq = (requestedRef.current += 1);
    return enqueue(() => syncAddress(seq));
  }

  function scheduleSync(): void {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      void requestSync();
    }, ADDRESS_SYNC_DELAY_MS);
  }

  useEffect(
    () => () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    },
    [],
  );

  // A reload with a complete address already saved: list its shipping methods again (the session
  // does not carry the quotes), without saving anything. The job lives in a ref so the effect
  // below depends only on whether there is such an address, and runs once.
  const hasSavedAddress =
    session.shippingAddress !== null &&
    isShippingComplete(formFrom(session.shippingAddress, ""), rules);
  const loadQuotesRef = useRef<() => Promise<boolean>>(() => Promise.resolve(true));
  useEffect(() => {
    loadQuotesRef.current = () =>
      enqueue(async () => {
        // Listing the methods can select one and recalculate: not while a completion is unresolved.
        if (!isCurrent() || completionUnresolved() || initialQuotesRequested.current) return true;
        initialQuotesRequested.current = true;
        const quoted = await requestShippingQuote(session.id);
        if (!isCurrent() || completionUnresolved()) return true;
        if (!quoted.ok) return fail(quoted.reason);
        applyQuotes(quoted.quotes);
        return chooseFrom(quoted.quotes);
      });
  });
  useEffect(() => {
    if (initialQuoteStamp.current !== renderedStamp) {
      initialQuoteStamp.current = renderedStamp;
      initialQuotesRequested.current = false;
    }
    if (draftMode || initialQuotesRequested.current || !hasSavedAddress || !isCurrent()) return;
    void loadQuotesRef.current();
  }, [draftMode, hasSavedAddress, isCurrent, renderedStamp]);

  // Signed-in customer: apply their account email once, so it never has to be typed.
  useEffect(() => {
    if (
      accountEmail === null ||
      session.contactEmail !== null ||
      accountEmailApplied.current ||
      accountEmailInFlight.current
    ) {
      return;
    }
    // A completion may still be running: the contact write waits for its resolution.
    if (
      !isCurrent() ||
      completionUnknownRef.current ||
      peekAttemptKey("complete", session.id) !== null
    )
      return;
    accountEmailInFlight.current = true;
    startTransition(async () => {
      const result = await setContactEmail(session.id, accountEmail);
      accountEmailInFlight.current = false;
      if (!isCurrent()) {
        if (mounted.current) setAccountEmailRetry((value) => value + 1);
        return;
      }
      accountEmailApplied.current = true;
      if (!result.ok) {
        setError(result.reason);
      } else {
        contactSetRef.current = accountEmail;
      }
    });
  }, [accountEmail, accountEmailRetry, session.contactEmail, session.id, isCurrent]);

  // `manual` is the merchant's own "mark as paid" provider: the public list never holds it, and no
  // path here may choose it even if it somehow did.
  const offered = (paymentMethods ?? []).filter((method) => method !== "manual");
  const chosenPayment =
    paymentChoice !== null && offered.includes(paymentChoice)
      ? paymentChoice
      : (offered[0] ?? null);
  const paymentBlocked = paymentMethods === null || offered.length === 0;
  const offline = chosenPayment !== null && OFFLINE_METHODS.has(chosenPayment);
  const addressComplete = isShippingComplete(shipping, rules);
  // An invoice's shipping is the merchant's: the shop's zones and rates do not gate it.
  const noDestinations = !draftMode && countries.length === 0;
  const noRates = !draftMode && addressComplete && quotesLoaded && quotes.length === 0;
  // The fields and the code box are read-only while a completion may be running, is unresolved, or
  // the order is placed (the checkout is final then).
  const formLocked = unresolved || submitting || placed;

  function onSelectShippingMethod(method: string): void {
    if (!isCurrent() || placedRef.current || completionUnresolved()) return;
    startTransition(async () => {
      if (!isCurrent() || completionUnresolved()) return;
      const selected = await selectShipping(session.id, method);
      if (!isCurrent() || completionUnresolved()) return;
      if (!selected.ok) {
        setError(selected.reason);
        return;
      }
      setError(null);
      setSelectedMethod(method);
      const recalculated = await recalculate(session.id);
      if (!isCurrent() || completionUnresolved()) return;
      if (!recalculated.ok) setError(recalculated.reason);
    });
  }

  /** Opens the payment of the placed order; the same handlers serve the first call and every retry. */
  function openPayment(): Promise<void> {
    return openPaymentFor(session.id, {
      isCurrent,
      onError: (reason) => setError(reason),
      onRedirect: (url) => {
        setRedirecting(true);
        window.location.assign(url);
      },
      onConfirmation: () => router.push(`/checkout/confirmation/${session.id}`),
    });
  }

  /**
   * The order exists (this call just placed it, or an earlier ambiguous one is now seen finished).
   * From here the form is in its completed phase: Processing stays while the payment opens, and a
   * failure leaves a payment-only retry (`onSubmit`), never the preparation steps again.
   */
  async function afterPlaced(cartCount: number | null | undefined): Promise<void> {
    if (!isCurrent()) return;
    // Resolved: the order exists. The key has done its work (a payment retry never completes again).
    markUnresolved(false);
    clearAttemptKey("complete", session.id);
    placedRef.current = true;
    setPlaced(true);
    // The header bubble shows what the shopper's current cart holds now (0 after a cart checkout,
    // their own quantity after an invoice one). Written here, not by the Server Action, so
    // completing never re-renders `/checkout` (no "Pay now" flash); unreadable (`null`) changes nothing.
    // An unreadable count (`null`/absent) still raises the cart write stamp (never guessing a zero):
    // a `/checkout` page Next hands back on Back was rendered under an older stamp, so it refreshes
    // into the placed-order state instead of showing an editable form.
    if (typeof cartCount === "number") setCartCountClient(cartCount);
    else markCartWritten();
    ownPlacedStamp.current = readCartWriteStamp(document.cookie);
    // Strictly after completion: the API only opens a payment for a completed checkout.
    setError(null);
    await openPayment();
  }

  /**
   * Step 7. One key per attempt: the same one is sent again for every retry after an unknown outcome
   * (no answer, or "still processing"), so a completion that is still running on the server is joined,
   * never duplicated. Only a definitive refusal ends the attempt (the next one gets a new key).
   */
  async function completeWithKey(): Promise<CheckoutActionResult | null> {
    if (!isCurrent()) return null;
    const key = attemptKey("complete", session.id);
    const outcome = await completeCheckout(session.id, key);
    if (!isCurrent() || peekAttemptKey("complete", session.id) !== key) return null;
    if (!outcome.ok && outcome.reason === "processing") {
      markUnresolved(true);
      // The runtime is still on this attempt: keep Processing and watch the owned checkout. Only the
      // order appearing resolves it; a failed or open read changes nothing (the key is kept).
      const waited = await waitForCompletion(session.id, isCurrent);
      if (!isCurrent() || peekAttemptKey("complete", session.id) !== key) return null;
      if (waited.state === "stale") return null;
      if (waited.state === "completed") {
        return { ok: true, checkoutSessionId: session.id, cartCount: waited.cartCount };
      }
      if (waited.state === "gone") {
        // The checkout is no longer this shopper's: nothing left to resolve.
        markUnresolved(false);
        clearAttemptKey("complete", session.id);
        return { ok: false, reason: "ownership" };
      }
      return { ok: false, reason: "network" };
    }
    if (!outcome.ok) {
      if (outcome.reason === "network") {
        markUnresolved(true);
      } else {
        markUnresolved(false);
        clearAttemptKey("complete", session.id);
      }
      return outcome;
    }
    return outcome;
  }

  /**
   * Steps 1-6 of "Complete order", in order, stopping at the first failure. Everything here is a
   * checkout-preparation write, so none of it runs again once the session is completed (or while a
   * completion's outcome is unknown) - see `placeOrder`.
   */
  async function prepareOrder(emailValue: string): Promise<boolean> {
    if (!isCurrent() || completionUnresolved()) return false;
    // The discounts the shopper reviewed. Tax and recalculation below refresh them server-side and
    // store the new snapshot, so completion's own check would compare against the refreshed one.
    const seen = {
      order: session.totals?.discountMinor ?? 0,
      shipping: session.totals?.shippingDiscountMinor ?? 0,
    };
    // 1. Contact. Wave 2a: the marketing answer rides along only when the box was shown, and is
    // sent again when the shopper changed it after the contact was first saved.
    const answer = marketingShown ? marketing : undefined;
    if (
      contactSetRef.current !== emailValue ||
      (answer !== undefined && contactMarketingRef.current !== answer)
    ) {
      const contact =
        answer === undefined
          ? await setContactEmail(session.id, emailValue)
          : await setContactEmail(session.id, emailValue, answer);
      if (!isCurrent() || completionUnresolved()) return false;
      if (!contact.ok) return fail(contact.reason);
      contactSetRef.current = emailValue;
      if (answer !== undefined) contactMarketingRef.current = answer;
    }
    // 2. Shipping address, its quote and a method (all skipped when the page already did them).
    if (!(await requestSync()) || !isCurrent() || completionUnresolved()) return false;
    // No method to ship by: the address has no rate at all (nothing to choose from), or none is chosen.
    if (!draftMode && selectedRef.current === null) {
      return fail(quoteCountRef.current === 0 ? "no-rates" : "no-shipping-method");
    }
    // 3. Billing: the shipping address when "same".
    const billingForm = billingMode === "same" ? shippingRef.current : billing;
    const billed = await setBillingAddress(session.id, toInput(billingForm, line2Hidden));
    if (!isCurrent() || completionUnresolved()) return false;
    if (!billed.ok) return fail(billed.reason);
    // 4. Payment: no stored instrument exists yet, so the ref is the provider key itself.
    if (chosenPayment === null) return fail("no-payment");
    const payment = await selectPayment(session.id, chosenPayment, chosenPayment);
    if (!isCurrent() || completionUnresolved()) return false;
    if (!payment.ok) return fail(payment.reason);
    // 5. Tax.
    const taxed = await requestTax(session.id);
    if (!isCurrent() || completionUnresolved()) return false;
    if (!taxed.ok) return fail(taxed.reason);
    // 6. Fresh totals. Stop before completing when the discounts are no longer the ones the
    // shopper saw (a code expired, a limit was reached): `recalculate` revalidated `/checkout`, so
    // the new total is on screen. Only discounts are compared — tax may legitimately appear here.
    // Unreadable figures (`null`) go on; completion's DISCOUNTS_CHANGED 409 is the backstop.
    const recalculated = await recalculate(session.id);
    if (!isCurrent() || completionUnresolved()) return false;
    if (!recalculated.ok) {
      // The tax step above no longer re-renders the page, yet it committed fresh discounts, tax and
      // totals. With the confirming recalculation lost, nothing else would show them: re-read the page
      // so the summary is the committed one, not the one the shopper looked at before pressing.
      router.refresh();
      return fail(recalculated.reason);
    }
    const fresh = recalculated.discounts;
    // An invoice checkout's discount is fixed by the merchant (the server refuses changes with
    // DRAFT_LOCKED), so there is nothing the shopper reviewed that could move.
    if (
      session.draftInvoice == null &&
      fresh !== null &&
      (fresh.order !== seen.order || fresh.shipping !== seen.shipping)
    ) {
      return fail("discounts-changed");
    }
    return true;
  }

  /** Every step of "Complete order", in order, stopping at the first failure. */
  async function placeOrder(emailValue: string): Promise<void> {
    if (!isCurrent()) return;
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    try {
      // The outcome of an earlier completion of this checkout is unknown (it timed out, the runtime
      // was still on it, or an earlier page load sent it - its key is stored): that attempt may still
      // be running or may already have made the order, so preparation must NOT run - every
      // preparation write bumps the session's version under it and can make its save fail, after
      // which a retry would place a second order. Only the completion itself is retried, with the
      // SAME key: the server replays it, says it is in flight, or refuses it definitively. A status
      // read (`checkCompletion`) is never consulted for this decision: it cannot prove the original
      // has stopped.
      if (!completionUnresolved()) {
        if (!(await prepareOrder(emailValue))) return;
      }
      // 7. Completion.
      const completed = await completeWithKey();
      if (!isCurrent() || completed === null) return;
      if (!completed.ok) {
        failFrom(completed);
        return;
      }
      // 8. Strictly after completion.
      await afterPlaced(completed.cartCount);
    } finally {
      if (mounted.current) {
        // A stale completion can still be in flight on the server. Keep its stored key locked,
        // but release this finished submission so a fresh same-session render can recover.
        if (!placedRef.current && peekAttemptKey("complete", session.id) !== null) {
          markUnresolved(true);
        }
        setSubmitting(false);
      }
    }
  }

  /**
   * Starts \"Complete order\". The lock is raised synchronously (outside the transition, whose own state
   * updates are held until the whole async action ends) so the fields are read-only from the click on.
   */
  function startPlacing(emailValue: string): void {
    setSubmitting(true);
    startTransition(async () => {
      await placeOrder(emailValue);
    });
  }

  function onSubmit(event: React.FormEvent): void {
    event.preventDefault();
    if (isPending || !isCurrent()) return;
    if (placedRef.current) {
      // The order is placed: only the payment is left, so only the payment is retried.
      startTransition(async () => {
        setError(null);
        await openPayment();
      });
      return;
    }
    // Nothing the shopper can type fixes these: say why in the top banner, never just do nothing.
    const blocked = submitBlocker();
    if (blocked !== null) {
      if (!completionUnresolved()) setAttempted(true); // the fields' own messages show as well
      fail(blocked);
      return;
    }
    // An unresolved completion is resumed as it is: the saved checkout is what it will place, the
    // typed values are not written (the fields are locked), so there is nothing to validate here.
    if (completionUnresolved()) {
      startPlacing("");
      return;
    }
    const emailValue = (accountEmail ?? email).trim();
    // The signed-in customer has no email field to mark: the banner has to say it.
    if (accountEmail !== null && emailValue === "") {
      fail("no-email");
      return;
    }
    setAttempted(true);
    const firstInvalid = firstInvalidFieldId(emailValue);
    if (firstInvalid !== null) {
      // Focus after React commits the messages; a fresh request also refocuses on repeat submits.
      clearError();
      setFocusRequest({ id: firstInvalid });
      return;
    }
    startPlacing(emailValue);
  }

  /** Why Complete order cannot even start, whatever is typed (`null`: nothing in the way). */
  function submitBlocker(): ErrorReason | null {
    if (noDestinations) return "no-destinations";
    if (paymentBlocked)
      return paymentMethods === null ? "payments-unavailable" : "no-payment-methods";
    if (noRates) return "no-rates";
    return null;
  }

  /** The DOM id of the first input, in page order, that Complete order cannot go on with. */
  function firstInvalidFieldId(emailValue: string): string | null {
    if (accountEmail === null && emailIssue(emailValue) !== null) return "contact-email";
    const [shippingIssue] = addressIssues(shipping, rules);
    if (shippingIssue !== undefined) return `shipping-${shippingIssue}`;
    if (billingMode === "different") {
      const [billingIssue] = addressIssues(billing, billingRules(line2Hidden));
      if (billingIssue !== undefined) return `billing-${billingIssue}`;
    }
    return null;
  }

  // What each input says, live once Complete order was pressed. The page's own checks come first;
  // a server 422 about an input the shopper has not touched since stays under it as well.
  const emailProblem = attempted && accountEmail === null ? emailIssue(email.trim()) : null;
  const emailMessage =
    emailProblem === null
      ? undefined
      : emailProblem === "missing"
        ? t.checkout.contact.emailMissing
        : t.checkout.contact.emailInvalid;
  const shippingErrors: AddressErrors = {
    ...fieldErrors,
    ...(attempted ? issueMessages(addressIssues(shipping, rules), shipping.country, t) : {}),
  };
  const billingErrors: AddressErrors =
    attempted && billingMode === "different"
      ? issueMessages(addressIssues(billing, billingRules(line2Hidden)), billing.country, t)
      : NO_FIELD_ERRORS;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <h1 className="text-2xl font-semibold tracking-tight">{t.checkout.title}</h1>
        {session.draftInvoice != null && (
          <span className="bg-muted text-muted-foreground rounded-full px-3 py-1 text-xs font-medium">
            <IsolatedText
              template={t.checkout.invoiceBadge}
              token="#{draft}"
              value={`#${session.draftInvoice.draftNumber}`}
            />
          </span>
        )}
      </div>

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_380px]">
        <details className="border-border rounded-lg border lg:hidden">
          <summary className="flex cursor-pointer items-center justify-between gap-3 px-4 py-3 text-sm font-medium">
            <span>{t.checkout.summary.show}</span>
            <span>
              <TotalValue
                session={session}
                quotes={quotes}
                selected={selectedMethod}
                locale={locale}
              />
            </span>
          </summary>
          <div className="border-border border-t p-4">
            <SummaryBody
              session={session}
              quotes={quotes}
              selected={selectedMethod}
              t={t}
              locale={locale}
              onError={setError}
              onDiscountChange={clearError}
              codesLocked={formLocked}
              isCurrent={isCurrent}
            />
          </div>
        </details>

        <form onSubmit={onSubmit} noValidate className="flex flex-col gap-8">
          {error !== null && (
            <ErrorBanner
              reason={error}
              t={t}
              bannerRef={bannerRef}
              invoice={draftMode}
              showRegister={settings.accountsMode !== "disabled"}
              lines={error === "out-of-stock" ? stockLines : undefined}
              session={session}
              locale={locale}
            />
          )}

          {/* Locked while a completion may still be running or is unresolved: a write now would bump
              the session under it (review-2 finding 1). Native `disabled` on the fieldset covers every
              input inside; the submit button stays outside so the attempt can always be resumed. */}
          <fieldset disabled={formLocked} className="m-0 flex min-w-0 flex-col gap-8 border-0 p-0">
            <Section title={t.checkout.sections.contact}>
              {accountEmail !== null ? (
                <p className="text-sm">
                  {t.checkout.signedInAs} {accountEmail}
                </p>
              ) : (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="contact-email">{t.checkout.contact.label}</Label>
                  <Input
                    id="contact-email"
                    type="email"
                    autoComplete="email"
                    required
                    aria-invalid={emailMessage === undefined ? undefined : "true"}
                    aria-describedby={
                      emailMessage === undefined
                        ? "contact-email-hint"
                        : "contact-email-error contact-email-hint"
                    }
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                  />
                  {emailMessage !== undefined && (
                    <p id="contact-email-error" role="alert" className="text-destructive text-xs">
                      {emailMessage}
                    </p>
                  )}
                  <p id="contact-email-hint" className="text-muted-foreground text-xs">
                    {t.checkout.contact.hint}
                  </p>
                </div>
              )}
              {marketingShown && (
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={marketing}
                    onChange={(event) => setMarketing(event.target.checked)}
                  />
                  <span>{t.checkout.marketing.label}</span>
                </label>
              )}
            </Section>

            <Section title={t.checkout.sections.delivery}>
              {noDestinations && (
                <div
                  role="alert"
                  className="border-destructive/40 bg-destructive/10 text-destructive rounded-md border px-3 py-2 text-sm"
                >
                  {t.checkout.noShippingDestinations}
                </div>
              )}
              <div
                onBlur={scheduleSync}
                onChange={(event) => {
                  if (event.target instanceof HTMLSelectElement) scheduleSync();
                }}
              >
                <AddressFields
                  idPrefix="shipping"
                  value={shipping}
                  onChange={(next) => {
                    const previous = shippingRef.current;
                    updateShipping(next);
                    // An edit answers the 422 about that input.
                    setFieldErrors((errors) => keepUnchanged(errors, previous, next));
                  }}
                  nameRequired={rules.nameRequired}
                  nameOptionalLabel={!rules.nameRequired}
                  phoneRequired={rules.phoneRequired}
                  line2Mode={rules.line2}
                  errors={shippingErrors}
                  countries={countries}
                  t={t}
                  locale={locale}
                />
              </div>
            </Section>

            <Section title={t.checkout.sections.shippingMethod}>
              {draftMode ? (
                <>
                  <p className="bg-muted/50 flex items-center justify-between gap-3 rounded-md px-3 py-3 text-sm">
                    <span dir="auto">
                      <bdi>{draftShippingLabel(session, t)}</bdi>
                    </span>
                    <span className="font-medium tabular-nums">
                      {priceLabel(session.totals?.shippingMinor ?? 0, session.currency, locale, t)}
                    </span>
                  </p>
                  <p className="text-muted-foreground text-xs">{t.checkout.fixedShippingHint}</p>
                </>
              ) : noRates ? (
                <div
                  role="alert"
                  className="border-destructive/40 bg-destructive/10 text-destructive rounded-md border px-3 py-2 text-sm"
                >
                  {t.checkout.noShippingRates}
                </div>
              ) : !addressComplete || quotes.length === 0 ? (
                <p className="text-muted-foreground bg-muted/50 rounded-md px-3 py-3 text-sm">
                  {t.checkout.shippingMethodHint}
                </p>
              ) : (
                <fieldset className="flex flex-col gap-2">
                  <legend className="sr-only">{t.checkout.sections.shippingMethod}</legend>
                  {quotes.map((quote) => (
                    <ChoiceCard key={quote.method} checked={selectedMethod === quote.method}>
                      <input
                        type="radio"
                        name="shipping-method"
                        value={quote.method}
                        disabled={isPending}
                        checked={selectedMethod === quote.method}
                        onChange={() => onSelectShippingMethod(quote.method)}
                      />
                      <span className="flex flex-1 flex-col gap-0.5">
                        <span>{quote.name}</span>
                        {quote.description != null && quote.description !== "" && (
                          <span className="text-muted-foreground text-xs">{quote.description}</span>
                        )}
                      </span>
                      <span className="font-medium">
                        {priceLabel(quote.rateAmountMinor, session.currency, locale, t)}
                      </span>
                    </ChoiceCard>
                  ))}
                </fieldset>
              )}
            </Section>

            <Section title={t.checkout.sections.payment}>
              <p className="text-muted-foreground text-sm">{t.checkout.paymentSecure}</p>
              {paymentBlocked ? (
                <div
                  role="alert"
                  className="border-destructive/40 bg-destructive/10 text-destructive rounded-md border px-3 py-2 text-sm"
                >
                  {paymentMethods === null
                    ? t.checkout.paymentMethodsUnavailable
                    : t.checkout.paymentNoMethods}
                </div>
              ) : (
                <fieldset className="flex flex-col gap-2">
                  <legend className="sr-only">{t.checkout.paymentMethodsLegend}</legend>
                  {offered.map((method) => (
                    <ChoiceCard key={method} checked={chosenPayment === method}>
                      <input
                        type="radio"
                        name="payment-method"
                        value={method}
                        disabled={isPending}
                        checked={chosenPayment === method}
                        onChange={() => setPaymentChoice(method)}
                      />
                      <span className="flex flex-1 flex-col gap-0.5">
                        <span>{methodLabel(method, t)}</span>
                        {chosenPayment === method && paymentDescription(method, t) !== null && (
                          <span className="text-muted-foreground text-xs">
                            {paymentDescription(method, t)}
                          </span>
                        )}
                      </span>
                    </ChoiceCard>
                  ))}
                </fieldset>
              )}
            </Section>

            <Section title={t.checkout.sections.billing}>
              <fieldset className="flex flex-col gap-2">
                <legend className="sr-only">{t.checkout.sections.billing}</legend>
                <ChoiceCard checked={billingMode === "same"}>
                  <input
                    type="radio"
                    name="billing-mode"
                    checked={billingMode === "same"}
                    onChange={() => setBillingMode("same")}
                  />
                  <span>{t.checkout.sameAsShipping}</span>
                </ChoiceCard>
                <ChoiceCard checked={billingMode === "different"}>
                  <input
                    type="radio"
                    name="billing-mode"
                    checked={billingMode === "different"}
                    onChange={() => setBillingMode("different")}
                  />
                  <span>{t.checkout.differentBilling}</span>
                </ChoiceCard>
              </fieldset>
              {billingMode === "different" && (
                <AddressFields
                  idPrefix="billing"
                  value={billing}
                  onChange={setBilling}
                  nameRequired={false}
                  nameOptionalLabel={false}
                  phoneRequired={false}
                  line2Mode={line2Hidden ? "hidden" : "optional"}
                  errors={billingErrors}
                  countries={billingCountries}
                  t={t}
                  locale={locale}
                />
              )}
            </Section>
          </fieldset>

          {redirecting ? (
            <p className="text-muted-foreground text-sm">{t.checkout.paymentRedirecting}</p>
          ) : (
            <Button
              type="submit"
              size="lg"
              className="w-full"
              // Never disabled by a blocker: a press that cannot go on says why (see `submitBlocker`).
              disabled={isPending}
              loading={isPending}
            >
              {isPending
                ? t.checkout.processing
                : placed
                  ? t.checkout.paymentPayNow
                  : offline
                    ? t.checkout.completeOrder
                    : t.checkout.paymentPayNow}
            </Button>
          )}
        </form>

        <aside
          aria-label={t.checkout.summary.title}
          className="border-border sticky top-6 hidden self-start rounded-lg border p-4 lg:order-last lg:block"
        >
          <SummaryBody
            session={session}
            quotes={quotes}
            selected={selectedMethod}
            t={t}
            locale={locale}
            onError={setError}
            onDiscountChange={clearError}
            codesLocked={formLocked}
            isCurrent={isCurrent}
          />
        </aside>
      </div>
    </div>
  );
}

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="flex flex-col gap-3">
      <h2 className="text-lg font-semibold">{title}</h2>
      {children}
    </section>
  );
}

/** A bordered row holding a radio and its text, highlighted while chosen. */
function ChoiceCard({
  checked,
  children,
}: {
  readonly checked: boolean;
  readonly children: ReactNode;
}) {
  return (
    <label
      className={`flex cursor-pointer items-center gap-3 rounded-md border px-3 py-3 text-sm ${
        checked ? "border-foreground bg-muted/40" : "border-border"
      }`}
    >
      {children}
    </label>
  );
}

/** A shipping price: "Free" when the rate costs nothing, like Shopify. */
function priceLabel(amountMinor: number, currency: string, locale: Locale, t: Dictionary): string {
  return amountMinor === 0
    ? t.checkout.summary.free
    : formatCurrency(locale, amountMinor, currency);
}

/**
 * The shopper-facing name of a provider key. The API returns keys only (no display name), so this
 * is the one place a label is chosen; a key this build has no label for renders as-is rather than
 * being dropped or guessed at.
 */
function methodLabel(method: string, t: Dictionary): string {
  if (method === "stripe" || method === "paymob" || method === "cod") {
    return t.checkout.paymentMethod[method];
  }
  return method;
}

/** What the selected method will do; a key this build does not know says nothing. */
function paymentDescription(method: string, t: Dictionary): string | null {
  if (method === "cod") return t.checkout.paymentDescription.offline;
  if (method === "stripe" || method === "paymob") return t.checkout.paymentDescription.online;
  return null;
}

function AddressFields({
  idPrefix,
  value,
  onChange,
  nameRequired,
  nameOptionalLabel,
  phoneRequired,
  line2Mode,
  errors,
  countries,
  t,
  locale,
}: {
  readonly idPrefix: string;
  readonly value: AddressForm;
  readonly onChange: (value: AddressForm) => void;
  /** The name input's `required`; the shipping address follows the shop's setting, billing never requires it. */
  readonly nameRequired: boolean;
  /** Wave 2a: the shop made the SHIPPING name optional, so its label says so (billing's label never changes). */
  readonly nameOptionalLabel: boolean;
  readonly phoneRequired: boolean;
  readonly line2Mode: Line2Mode;
  readonly errors: AddressErrors;
  readonly countries: readonly CountryOption[];
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const provinceKey = provinceLabelKey(value.country);
  const provinces = [...(PROVINCES[value.country] ?? [])].sort((a, b) =>
    a[locale].localeCompare(b[locale], locale),
  );
  // A country saved on the session that the shop's zones no longer name stays visible, so the
  // shopper sees what is selected; Shipping then answers "not available" for it.
  const known = countries.some((option) => option.code === value.country);
  function text(key: keyof AddressForm) {
    return (event: React.ChangeEvent<HTMLInputElement>) =>
      onChange({ ...value, [key]: event.target.value });
  }
  const id = (name: string) => `${idPrefix}-${name}`;
  /** The invalid state of one input and the message that explains it (what a screen reader hears too). */
  const invalid = (name: AddressField) => ({
    "aria-invalid": errors[name] === undefined ? undefined : ("true" as const),
    "aria-describedby": errors[name] === undefined ? undefined : `${id(name)}-error`,
  });
  const message = (name: AddressField) =>
    errors[name] === undefined ? null : (
      <p id={`${id(name)}-error`} role="alert" className="text-destructive text-xs">
        {errors[name]}
      </p>
    );

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <Label htmlFor={id("country")}>{t.checkout.address.country}</Label>
        <select
          id={id("country")}
          className={SELECT_CLASS}
          required
          autoComplete="country"
          {...invalid("country")}
          value={value.country}
          onChange={(event) => onChange({ ...value, country: event.target.value, province: "" })}
        >
          {value.country === "" && <option value="">{t.checkout.address.selectCountry}</option>}
          {value.country !== "" && !known && (
            <option value={value.country}>{countryName(value.country, locale)}</option>
          )}
          {countries.map((option) => (
            <option key={option.code} value={option.code}>
              {option.name}
            </option>
          ))}
        </select>
        {message("country")}
      </div>
      {provinceKey !== null && (
        <div className="flex flex-col gap-1">
          <Label htmlFor={id("province")}>{t.checkout.address[provinceKey]}</Label>
          <select
            id={id("province")}
            className={SELECT_CLASS}
            required
            autoComplete="address-level1"
            {...invalid("province")}
            value={value.province}
            onChange={(event) => onChange({ ...value, province: event.target.value })}
          >
            {value.province === "" && <option value="">{t.checkout.address.selectProvince}</option>}
            {provinces.map((province) => (
              <option key={province.code} value={province.code}>
                {province[locale]}
              </option>
            ))}
          </select>
          {message("province")}
        </div>
      )}
      <div className="flex flex-col gap-1">
        <Label htmlFor={id("name")}>
          {nameOptionalLabel ? t.checkout.address.nameOptional : t.checkout.address.name}
        </Label>
        <Input
          id={id("name")}
          required={nameRequired}
          autoComplete="name"
          {...invalid("name")}
          value={value.name}
          onChange={text("name")}
        />
        {message("name")}
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={id("line1")}>{t.checkout.address.line1}</Label>
        <Input
          id={id("line1")}
          required
          autoComplete="address-line1"
          {...invalid("line1")}
          value={value.line1}
          onChange={text("line1")}
        />
        {message("line1")}
      </div>
      {line2Mode !== "hidden" && (
        <div className="flex flex-col gap-1">
          <Label htmlFor={id("line2")}>
            {line2Mode === "required" ? t.checkout.address.line2Required : t.checkout.address.line2}
          </Label>
          <Input
            id={id("line2")}
            required={line2Mode === "required"}
            autoComplete="address-line2"
            {...invalid("line2")}
            value={value.line2}
            onChange={text("line2")}
          />
          {message("line2")}
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={id("city")}>{t.checkout.address.city}</Label>
          <Input
            id={id("city")}
            required
            autoComplete="address-level2"
            {...invalid("city")}
            value={value.city}
            onChange={text("city")}
          />
          {message("city")}
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={id("postalCode")}>{t.checkout.address.postalCode}</Label>
          <Input
            id={id("postalCode")}
            autoComplete="postal-code"
            value={value.postalCode}
            onChange={text("postalCode")}
          />
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor={id("phone")}>
          {phoneRequired ? t.checkout.address.phone : t.checkout.address.phoneOptional}
        </Label>
        <Input
          id={id("phone")}
          type="tel"
          dir="ltr"
          required={phoneRequired}
          autoComplete="tel"
          aria-invalid={errors.phone === undefined ? undefined : "true"}
          aria-describedby={`${id("phone")}-hint`}
          value={value.phone}
          onChange={text("phone")}
        />
        <p
          id={`${id("phone")}-hint`}
          // The phone's message takes the hint's place (and its id), in the same destructive style.
          role={errors.phone === undefined ? undefined : "alert"}
          className={
            errors.phone === undefined
              ? "text-muted-foreground text-xs"
              : "text-destructive text-xs"
          }
        >
          {errors.phone ?? t.checkout.address.phoneHint}
        </p>
      </div>
    </div>
  );
}

const NO_FIELD_ERRORS: AddressErrors = {};

/** The sign shown before a discount amount (U+2212, a real minus). */
const MINUS = "−";

/** Display-only sum of the lines (price × quantity); the server's totals take over once they exist. */
function linesTotal(session: CheckoutSessionSummary): number {
  return session.items.reduce((sum, item) => sum + item.unitPriceAmountMinor * item.quantity, 0);
}

/** The shipping figure to show, or null before a method is selected. */
function shippingAmount(
  session: CheckoutSessionSummary,
  quotes: readonly ShippingQuoteSummary[],
  selected: string | null,
): number | null {
  // An invoice's shipping is fixed on its totals whether or not a method id was recorded.
  if (session.draftInvoice != null && session.totals !== null) return session.totals.shippingMinor;
  if (selected === null) return null;
  if (session.totals !== null) return session.totals.shippingMinor;
  return quotes.find((quote) => quote.method === selected)?.rateAmountMinor ?? null;
}

function totalAmount(
  session: CheckoutSessionSummary,
  quotes: readonly ShippingQuoteSummary[],
  selected: string | null,
): number {
  // The server's total, always: with discounts in play the client never works one out itself.
  if (session.totals !== null) return session.totals.grandTotalMinor;
  const subtotal = linesTotal(session);
  if (selected === null) return subtotal;
  return subtotal + (shippingAmount(session, quotes, selected) ?? 0);
}

/** The total with its currency code in a muted prefix, like Shopify. */
function TotalValue({
  session,
  quotes,
  selected,
  locale,
}: {
  readonly session: CheckoutSessionSummary;
  readonly quotes: readonly ShippingQuoteSummary[];
  readonly selected: string | null;
  readonly locale: Locale;
}) {
  return (
    <CurrencyAmount
      currency={session.currency}
      locale={locale}
      amountMinor={totalAmount(session, quotes, selected)}
    />
  );
}

function SummaryBody({
  session,
  quotes,
  selected,
  t,
  locale,
  onError,
  onDiscountChange,
  codesLocked,
  isCurrent,
}: {
  readonly isCurrent: () => boolean;
  /** Codes are written to the checkout: not while a completion may be running or is unresolved. */
  readonly codesLocked: boolean;
  readonly session: CheckoutSessionSummary;
  readonly quotes: readonly ShippingQuoteSummary[];
  readonly selected: string | null;
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly onError: (reason: ErrorReason) => void;
  /** A code was applied or removed: the page's banner/notice is stale. */
  readonly onDiscountChange: () => void;
}) {
  const shippingMinor = shippingAmount(session, quotes, selected);
  const shippingDiscountMinor = session.totals?.shippingDiscountMinor ?? 0;
  return (
    <div className="flex flex-col gap-4">
      <OrderSummaryLines items={session.items} currency={session.currency} locale={locale} t={t} />
      {session.draftInvoice == null && (
        <CheckoutDiscountCode
          checkoutSessionId={session.id}
          codes={session.discount?.codes ?? []}
          t={t}
          onError={onError}
          onSuccess={onDiscountChange}
          locked={codesLocked}
          isCurrent={isCurrent}
        />
      )}
      <dl className="border-border flex flex-col gap-1.5 border-t pt-3 text-sm">
        <SummaryRow
          label={t.checkout.summary.subtotal}
          value={formatCurrency(
            locale,
            session.totals?.subtotalMinor ?? linesTotal(session),
            session.currency,
          )}
        />
        {session.draftInvoice != null && (session.totals?.discountMinor ?? 0) > 0 && (
          <SummaryRow
            label={<bdi>{discountLabel(session, t)}</bdi>}
            value={`−${formatCurrency(locale, session.totals?.discountMinor ?? 0, session.currency)}`}
          />
        )}
        {(session.draftInvoice != null ? [] : (session.discount?.applied ?? []))
          .filter((applied) => applied.discountClass !== "shipping")
          .map((applied, index) => (
            <SummaryRow
              key={`${applied.code ?? applied.title}-${index}`}
              label={<bdi>{applied.code ?? applied.title}</bdi>}
              value={`${MINUS}${formatCurrency(locale, applied.amountMinor, session.currency)}`}
            />
          ))}
        <SummaryRow
          label={t.checkout.summary.shipping}
          value={
            shippingMinor === null ? (
              t.checkout.summary.enterShippingAddress
            ) : shippingDiscountMinor > 0 ? (
              <>
                <s className="text-muted-foreground me-2">
                  {formatCurrency(locale, shippingMinor, session.currency)}
                </s>
                {priceLabel(
                  Math.max(0, shippingMinor - shippingDiscountMinor),
                  session.currency,
                  locale,
                  t,
                )}
              </>
            ) : (
              priceLabel(shippingMinor, session.currency, locale, t)
            )
          }
          muted={shippingMinor === null}
        />
        {session.totals !== null &&
          session.totals.taxMinor > 0 &&
          session.totals.taxIncluded !== true && (
            <SummaryRow
              label={t.checkout.summary.taxes}
              value={formatCurrency(locale, session.totals.taxMinor, session.currency)}
            />
          )}
        <OrderSummaryTotal
          label={t.checkout.summary.total}
          currency={session.currency}
          locale={locale}
          amountMinor={totalAmount(session, quotes, selected)}
        />
        {session.totals !== null &&
          session.totals.taxMinor > 0 &&
          session.totals.taxIncluded === true && (
            <p className="text-muted-foreground text-end text-xs">
              {t.checkout.summary.includingTaxes.replace(
                "{tax}",
                formatCurrency(locale, session.totals.taxMinor, session.currency),
              )}
            </p>
          )}
      </dl>
    </div>
  );
}

/** The server names a nameless merchant discount in English; the shopper sees it in their language. */
const DEFAULT_DISCOUNT_TITLE = "Custom discount";

/** The merchant's reason or title for the discount on an invoice, or the plain word "Discount". */
function discountLabel(session: CheckoutSessionSummary, t: Dictionary): string {
  const title = session.discount?.applied[0]?.title;
  return title === undefined || title === "" || title === DEFAULT_DISCOUNT_TITLE
    ? t.checkout.summary.discount
    : title;
}

/** The server's English name for free shipping a merchant did not name in their own words. */
const DEFAULT_FREE_SHIPPING_TITLE = "Free shipping";

/**
 * The name of an invoice's fixed shipping (final review M-2): the merchant's own, or — for the
 * server's English "Free shipping" at no cost — the plain localized "Shipping", priced "Free".
 */
function draftShippingLabel(session: CheckoutSessionSummary, t: Dictionary): string {
  const name = session.totals?.shippingName;
  const freeByDefault =
    name === DEFAULT_FREE_SHIPPING_TITLE && (session.totals?.shippingMinor ?? 0) === 0;
  return name === undefined || name === null || name === "" || freeByDefault
    ? t.checkout.summary.shipping
    : name;
}
