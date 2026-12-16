import type { ReactNode } from "react";
import Link from "next/link";
import { CheckIcon, PackageXIcon } from "lucide-react";
import { Button } from "@platform/ui";
import { provinceName } from "@platform/regions";
import { POLICY_TITLES, policyPath, type PolicyType } from "@platform/storefront-content";
import { countryName } from "@/lib/checkout-address";
import { formatCurrency, formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { CheckoutAddressSummary, CheckoutSessionSummary } from "@/lib/runtime-api";
import type { Dictionary } from "@/messages/en";
import { IsolatedText } from "./isolated-text";
import { CurrencyAmount, OrderSummaryLines, OrderSummaryTotal, SummaryRow } from "./order-summary";
import { OrderSummaryToggle } from "./order-summary-toggle";
import { StatePanel } from "./state-panel";

/** The one panel every "no order to show here" case renders (unknown, foreign, or unfinished). */
export function ConfirmationMissingPanel({ t }: { readonly t: Dictionary }) {
  return (
    <StatePanel
      icon={<PackageXIcon className="size-6" />}
      title={t.checkout.confirmation.missingTitle}
      body={t.checkout.confirmation.missingBody}
      action={{ href: "/", label: t.checkout.confirmation.backToShop }}
    />
  );
}

/** The word the greeting uses: the first name on the shipping address, else the billing one. */
export function firstNameOf(session: CheckoutSessionSummary): string | null {
  for (const full of [session.shippingAddress?.name, session.billingAddress?.name]) {
    const first = full?.trim().split(/\s+/)[0];
    if (first !== undefined && first.length > 0) return first;
  }
  return null;
}

/** The policies the receipt links to (Shopify's footer row), in the order the shop lists them. */
const RECEIPT_POLICIES: readonly PolicyType[] = ["refund", "privacy", "terms"];

function AddressBlock({
  address,
  locale,
}: {
  readonly address: CheckoutAddressSummary;
  readonly locale: Locale;
}) {
  const lines = [
    address.name,
    address.line1,
    address.line2,
    [address.city, address.postalCode]
      .filter((part) => part !== undefined && part !== "")
      .join(" "),
    ...cityLine({ ...address, city: "" }, locale),
    countryName(address.country, locale),
  ].filter((line): line is string => line !== undefined && line !== null && line.trim() !== "");
  return (
    <address className="flex flex-col text-sm not-italic">
      {lines.map((line, index) => (
        <bdi key={`${index}-${line}`} dir="auto" className="block">
          {line}
        </bdi>
      ))}
    </address>
  );
}

/** A label above its value in the customer card: muted label, strong value. */
function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-muted-foreground text-sm">{title}</h3>
      <div className="text-foreground font-medium">{children}</div>
    </section>
  );
}

/** A framed message box of the main column («طلبك اتأكّد», «تحديثات الطلب», COD). */
function Box({ children }: { readonly children: ReactNode }) {
  return (
    <section className="border-border flex flex-col gap-1.5 rounded-lg border p-4">
      {children}
    </section>
  );
}

function paymentLabel(method: string | null, t: Dictionary): string {
  switch (method) {
    case "cod":
      return t.checkout.paymentMethod.cod;
    case "stripe":
      return t.checkout.paymentMethod.stripe;
    case "paymob":
      return t.checkout.paymentMethod.paymob;
    default:
      return t.checkout.confirmation.paymentOther;
  }
}

const trimmed = (value: string | null | undefined): string => value?.trim() ?? "";

/** Two addresses are the same when every field a shopper types matches (case and spacing aside). */
function sameAddress(a: CheckoutAddressSummary, b: CheckoutAddressSummary): boolean {
  const norm = (value: string | null | undefined): string => trimmed(value).toLowerCase();
  return (
    norm(a.name) === norm(b.name) &&
    norm(a.phone) === norm(b.phone) &&
    norm(a.line1) === norm(b.line1) &&
    norm(a.line2) === norm(b.line2) &&
    norm(a.city) === norm(b.city) &&
    norm(a.postalCode) === norm(b.postalCode) &&
    norm(a.country) === norm(b.country) &&
    norm(a.province) === norm(b.province)
  );
}

/** «القاهرة، مصر»-style line of the address card: the city, then the governorate when it has a name. */
function cityLine(address: CheckoutAddressSummary, locale: Locale): string[] {
  const parts: string[] = [];
  if (trimmed(address.city) !== "") parts.push(trimmed(address.city));
  const code = trimmed(address.province);
  if (code !== "") {
    const name = provinceName(code, locale);
    // an unknown code comes back unchanged: never show a raw code
    if (name !== code && trimmed(name).toLowerCase() !== trimmed(address.city).toLowerCase()) {
      parts.push(name);
    }
  }
  return parts;
}

/**
 * The thank-you page body, Shopify-style: on large screens a main column (status, address card,
 * confirmed, order updates, the cash-on-delivery instruction, the customer information card, the
 * way on, the policy links) beside a sticky, muted order summary; on small screens one column with
 * the summary collapsed under the header (`OrderSummaryToggle`, one DOM copy of the lines).
 *
 * Renders only what the owner's checkout session returned. Logical CSS only (RTL), and every name
 * or address line is isolated in `<bdi dir="auto">` so a Latin street inside Arabic text cannot
 * reorder. `policies` is what the shop has set and shows (`shell.footer.policies`): `[]` hides the
 * help row and the policy row, and `"contact"` is the help link's target.
 */
export function OrderConfirmation({
  session,
  t,
  locale,
  signedIn,
  policies = [],
}: {
  readonly session: CheckoutSessionSummary;
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly signedIn: boolean;
  readonly policies?: readonly PolicyType[];
}) {
  const c = t.checkout.confirmation;
  const totals = session.totals;
  const currency = session.currency;
  const money = (minor: number) => formatCurrency(locale, minor, currency);
  const firstName = firstNameOf(session);
  const orderNumber =
    session.orderNumber !== undefined && session.orderNumber !== null ? session.orderNumber : null;
  const email = trimmed(session.contactEmail) === "" ? null : trimmed(session.contactEmail);
  const phoneRaw = session.shippingAddress?.phone ?? session.billingAddress?.phone ?? null;
  const phone = trimmed(phoneRaw) === "" ? null : trimmed(phoneRaw);
  const shippingName = totals?.shippingName ?? null;
  const cod = session.selectedPaymentMethod === "cod";

  const discounts =
    session.draftInvoice == null
      ? (session.discount?.applied ?? []).filter((applied) => applied.discountClass !== "shipping")
      : [];
  const discountMinor = totals?.discountMinor ?? 0;
  const shippingDiscountMinor = totals?.shippingDiscountMinor ?? 0;
  const shippingNet =
    totals === null ? 0 : Math.max(0, totals.shippingMinor - shippingDiscountMinor);
  const taxIncluded = totals?.taxIncluded === true;
  const pieces = session.items.reduce((sum, item) => sum + item.quantity, 0);
  const subtotalLabel =
    pieces === 1
      ? t.checkout.summary.subtotalItem
      : t.checkout.summary.subtotalItems.replace("{count}", formatNumber(locale, pieces));

  const address = session.shippingAddress;
  const addressLine = address === null ? [] : cityLine(address, locale);
  const billing = session.billingAddress;
  const helpAvailable = policies.includes("contact");
  const policyLinks = RECEIPT_POLICIES.filter((type) => policies.includes(type));

  return (
    <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_380px]">
      <OrderSummaryToggle
        label={t.checkout.summary.title}
        total={
          totals === null ? null : (
            <CurrencyAmount
              currency={currency}
              locale={locale}
              amountMinor={totals.grandTotalMinor}
            />
          )
        }
      >
        <div className="flex flex-col gap-4">
          <OrderSummaryLines
            items={session.items}
            currency={currency}
            locale={locale}
            t={t}
            isolate
          />
          {totals !== null && (
            <dl className="border-border flex flex-col gap-1.5 border-t pt-3 text-sm">
              <SummaryRow label={subtotalLabel} value={money(totals.subtotalMinor)} />
              {discounts.map((applied, index) => (
                <SummaryRow
                  key={`${applied.code ?? applied.title}-${index}`}
                  label={
                    applied.code == null ? (
                      <bdi dir="auto">{applied.title}</bdi>
                    ) : (
                      <bdi
                        dir="auto"
                        className="border-border bg-background text-foreground break-all rounded-md border px-2 py-1"
                      >
                        {applied.code}
                      </bdi>
                    )
                  }
                  value={`−${money(applied.amountMinor)}`}
                />
              ))}
              {discounts.length === 0 && discountMinor > 0 && (
                <SummaryRow
                  label={t.checkout.summary.discount}
                  value={`−${money(discountMinor)}`}
                />
              )}
              <SummaryRow
                label={
                  <>
                    {t.checkout.summary.shipping}
                    {shippingName !== null && (
                      <>
                        {" "}
                        (<bdi dir="auto">{shippingName}</bdi>)
                      </>
                    )}
                  </>
                }
                value={
                  shippingNet === 0 ? (
                    t.checkout.summary.free
                  ) : shippingDiscountMinor > 0 ? (
                    <>
                      <s className="text-muted-foreground me-2">{money(totals.shippingMinor)}</s>
                      {money(shippingNet)}
                    </>
                  ) : (
                    money(shippingNet)
                  )
                }
              />
              {totals.taxMinor > 0 && !taxIncluded && (
                <SummaryRow label={t.checkout.summary.taxes} value={money(totals.taxMinor)} />
              )}
              <OrderSummaryTotal
                label={c.total}
                currency={currency}
                locale={locale}
                amountMinor={totals.grandTotalMinor}
              />
              {totals.taxMinor > 0 && taxIncluded && (
                <p className="text-muted-foreground text-end text-xs">
                  {t.checkout.summary.includingTaxes.replace("{tax}", money(totals.taxMinor))}
                </p>
              )}
            </dl>
          )}
        </div>
      </OrderSummaryToggle>

      <div className="flex min-w-0 flex-col gap-6">
        <div className="flex items-center gap-4">
          <span
            className="border-primary text-primary flex size-12 shrink-0 items-center justify-center rounded-full border-2"
            aria-hidden="true"
          >
            <CheckIcon className="size-6" />
          </span>
          <div className="flex min-w-0 flex-col gap-1">
            {orderNumber !== null && (
              <p className="text-muted-foreground text-sm">
                <IsolatedText template={c.orderNumber} token="{number}" value={orderNumber} />
              </p>
            )}
            <h1 className="text-2xl font-semibold tracking-tight">
              {firstName === null ? (
                c.thankYouNoName
              ) : (
                <IsolatedText template={c.thankYou} token="{name}" value={firstName} />
              )}
            </h1>
          </div>
        </div>

        {address !== null && addressLine.length > 0 && (
          <Box>
            <h2 className="text-muted-foreground text-sm">{c.deliveringTo}</h2>
            <p className="font-medium">
              {addressLine.map((part, index) => (
                <span key={`${index}-${part}`}>
                  {index > 0 && (locale === "ar" ? "، " : ", ")}
                  <bdi dir="auto">{part}</bdi>
                </span>
              ))}
            </p>
          </Box>
        )}

        <Box>
          <h2 className="font-semibold">{c.confirmed}</h2>
          {email !== null ? (
            <p className="text-muted-foreground text-sm">{c.confirmedBodyEmail}</p>
          ) : (
            phone !== null && (
              <p className="text-muted-foreground text-sm">
                <IsolatedPhone template={c.confirmedBodyPhone} phone={phone} />
              </p>
            )
          )}
        </Box>

        {email !== null && (
          <Box>
            <h2 className="font-semibold">{c.updatesTitle}</h2>
            <p className="text-muted-foreground text-sm">{c.updatesBody}</p>
          </Box>
        )}

        {cod && totals !== null && (
          <Box>
            <p className="font-medium">
              {c.codNotice.replace("{total}", money(totals.grandTotalMinor))}
            </p>
          </Box>
        )}

        <div className="border-border grid gap-6 rounded-lg border p-4 sm:grid-cols-2">
          {(email !== null || phone !== null) && (
            <Section title={c.contactInformation}>
              <div className="flex flex-col text-sm">
                {email !== null && <bdi dir="ltr">{email}</bdi>}
                {phone !== null && <bdi dir="ltr">{phone}</bdi>}
              </div>
            </Section>
          )}
          {address !== null && (
            <Section title={c.shippingAddress}>
              <AddressBlock address={address} locale={locale} />
            </Section>
          )}
          {shippingName !== null && (
            <Section title={t.checkout.sections.shippingMethod}>
              <p className="text-sm">
                <bdi dir="auto">{shippingName}</bdi>
              </p>
            </Section>
          )}
          <Section title={t.checkout.sections.payment}>
            <p className="text-sm">
              {paymentLabel(session.selectedPaymentMethod, t)}
              {cod && totals !== null && ` · ${money(totals.grandTotalMinor)}`}
            </p>
          </Section>
          {billing !== null && (
            <Section title={t.checkout.sections.billing}>
              {address !== null && sameAddress(address, billing) ? (
                <p className="text-sm">{c.billingSameAsShipping}</p>
              ) : (
                <AddressBlock address={billing} locale={locale} />
              )}
            </Section>
          )}
        </div>

        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          {helpAvailable ? (
            <p className="text-sm">
              {c.needHelp}{" "}
              <Link href={policyPath("contact")} className="text-primary underline">
                {c.contactUs}
              </Link>
            </p>
          ) : (
            <span />
          )}
          <div className="flex flex-wrap items-center gap-3 sm:justify-end">
            {signedIn && (
              <Button asChild variant="outline">
                <Link href="/account">{c.viewAccount}</Link>
              </Button>
            )}
            <Button asChild>
              <Link href="/">{c.continueShopping}</Link>
            </Button>
          </div>
        </div>

        {policyLinks.length > 0 && (
          <nav
            aria-label={c.policiesLabel}
            className="border-border text-muted-foreground flex flex-wrap gap-x-4 gap-y-1 border-t pt-4 text-sm"
          >
            {policyLinks.map((type) => (
              <Link key={type} href={policyPath(type)} className="underline">
                {POLICY_TITLES[type][locale]}
              </Link>
            ))}
          </nav>
        )}
      </div>
    </div>
  );
}

/** The phone sentence with the number isolated left-to-right inside it (it is digits, never reordered). */
function IsolatedPhone({ template, phone }: { readonly template: string; readonly phone: string }) {
  const at = template.indexOf("{phone}");
  if (at === -1) return <>{template}</>;
  return (
    <>
      {template.slice(0, at)}
      <bdi dir="ltr">{phone}</bdi>
      {template.slice(at + "{phone}".length)}
    </>
  );
}
