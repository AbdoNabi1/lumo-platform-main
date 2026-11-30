import type { ReactNode } from "react";
import Link from "next/link";
import { CheckCircle2Icon, PackageXIcon } from "lucide-react";
import { Button, Card, CardContent } from "@platform/ui";
import { countryName } from "@/lib/checkout-address";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { CheckoutAddressSummary, CheckoutSessionSummary } from "@/lib/runtime-api";
import type { Dictionary } from "@/messages/en";
import { IsolatedText } from "./isolated-text";
import { LineThumb } from "./line-thumb";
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

function Row({
  label,
  value,
  muted = false,
}: {
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly muted?: boolean;
}) {
  return (
    <div className="flex items-baseline justify-between gap-4">
      <dt className={muted ? "text-muted-foreground" : undefined}>{label}</dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  );
}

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

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h3 className="text-sm font-semibold">{title}</h3>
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

/**
 * The thank-you page body, laid out like Shopify's: greeting, order number, "Your order is
 * confirmed", the items and totals, then contact, addresses, shipping and payment, and the way on.
 * Renders only what the owner's checkout session returned. Logical CSS only (RTL), and every name or
 * address line is isolated in `<bdi dir="auto">` so a Latin street inside Arabic text cannot reorder.
 */
export function OrderConfirmation({
  session,
  t,
  locale,
  signedIn,
}: {
  readonly session: CheckoutSessionSummary;
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly signedIn: boolean;
}) {
  const c = t.checkout.confirmation;
  const totals = session.totals;
  const currency = session.currency;
  const money = (minor: number) => formatCurrency(locale, minor, currency);
  const firstName = firstNameOf(session);
  const orderNumber =
    session.orderNumber !== undefined && session.orderNumber !== null ? session.orderNumber : null;
  const phone = session.shippingAddress?.phone ?? session.billingAddress?.phone ?? null;
  const shippingName = totals?.shippingName ?? null;

  const discounts =
    session.draftInvoice == null
      ? (session.discount?.applied ?? []).filter((applied) => applied.discountClass !== "shipping")
      : [];
  const discountMinor = totals?.discountMinor ?? 0;
  const shippingDiscountMinor = totals?.shippingDiscountMinor ?? 0;
  const shippingNet =
    totals === null ? 0 : Math.max(0, totals.shippingMinor - shippingDiscountMinor);
  const taxIncluded = totals?.taxIncluded === true;

  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardContent className="flex items-center gap-4 py-8">
          <span
            className="bg-success-subtle text-success-foreground flex size-12 shrink-0 items-center justify-center rounded-lg"
            aria-hidden="true"
          >
            <CheckCircle2Icon className="size-6" />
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
            <p className="text-md font-medium" role="note">
              {c.confirmed}
            </p>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardContent className="flex flex-col gap-4 py-6">
          <h2 className="text-lg font-semibold">{t.checkout.summary.title}</h2>
          <ul className="flex flex-col gap-3">
            {session.items.map((item, index) => (
              <li
                key={`${item.productId}-${item.variantId ?? index}`}
                className="flex gap-3 text-sm"
              >
                <LineThumb
                  url={item.imageUrl}
                  alt={item.title ?? item.productId}
                  size={64}
                  noImageLabel={t.product.gallery.noImage}
                >
                  <span
                    aria-label={`${t.checkout.summary.quantity} ${item.quantity}`}
                    className="bg-muted-foreground text-background absolute -end-2 -top-2 flex min-w-5 items-center justify-center rounded-full px-1.5 text-xs"
                  >
                    {item.quantity}
                  </span>
                </LineThumb>
                <span className="flex min-w-0 flex-1 flex-col">
                  <bdi dir="auto" className="truncate font-medium">
                    {item.title ?? item.productId}
                  </bdi>
                  {item.variantTitle != null && (
                    <bdi dir="auto" className="text-muted-foreground text-xs">
                      {item.variantTitle}
                    </bdi>
                  )}
                </span>
                <span className="tabular-nums">
                  {money(item.unitPriceAmountMinor * item.quantity)}
                </span>
              </li>
            ))}
          </ul>
          {totals !== null && (
            <dl className="border-border flex flex-col gap-1.5 border-t pt-3 text-sm">
              <Row label={t.checkout.summary.subtotal} value={money(totals.subtotalMinor)} />
              {discounts.map((applied, index) => (
                <Row
                  key={`${applied.code ?? applied.title}-${index}`}
                  label={<bdi dir="auto">{applied.code ?? applied.title}</bdi>}
                  value={`−${money(applied.amountMinor)}`}
                />
              ))}
              {discounts.length === 0 && discountMinor > 0 && (
                <Row label={t.checkout.summary.discount} value={`−${money(discountMinor)}`} />
              )}
              <Row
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
                <Row label={t.checkout.summary.taxes} value={money(totals.taxMinor)} />
              )}
              <div className="border-border mt-1 flex items-baseline justify-between border-t pt-3">
                <dt className="text-base font-semibold">{c.total}</dt>
                <dd className="text-xl font-semibold">{money(totals.grandTotalMinor)}</dd>
              </div>
              {totals.taxMinor > 0 && taxIncluded && (
                <p className="text-muted-foreground text-end text-xs">
                  {t.checkout.summary.includingTaxes.replace("{tax}", money(totals.taxMinor))}
                </p>
              )}
            </dl>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="grid gap-6 py-6 sm:grid-cols-2">
          {(session.contactEmail !== null || phone !== null) && (
            <Section title={c.contactInformation}>
              <div className="flex flex-col text-sm">
                {session.contactEmail !== null && <bdi dir="ltr">{session.contactEmail}</bdi>}
                {phone !== null && <bdi dir="ltr">{phone}</bdi>}
              </div>
            </Section>
          )}
          <Section title={t.checkout.sections.payment}>
            <p className="text-sm">{paymentLabel(session.selectedPaymentMethod, t)}</p>
            {session.selectedPaymentMethod === "cod" && totals !== null && (
              <p className="text-sm font-medium">
                {c.codNotice.replace("{total}", money(totals.grandTotalMinor))}
              </p>
            )}
          </Section>
          {session.shippingAddress !== null && (
            <Section title={c.shippingAddress}>
              <AddressBlock address={session.shippingAddress} locale={locale} />
            </Section>
          )}
          {session.billingAddress !== null && (
            <Section title={t.checkout.sections.billing}>
              <AddressBlock address={session.billingAddress} locale={locale} />
            </Section>
          )}
          {shippingName !== null && (
            <Section title={t.checkout.sections.shippingMethod}>
              <p className="text-sm">
                <bdi dir="auto">{shippingName}</bdi>
              </p>
            </Section>
          )}
        </CardContent>
      </Card>

      <div className="flex flex-wrap items-center gap-3">
        <Button asChild>
          <Link href="/">{c.continueShopping}</Link>
        </Button>
        {signedIn && (
          <Button asChild variant="outline">
            <Link href="/account">{c.viewAccount}</Link>
          </Button>
        )}
      </div>
    </div>
  );
}
