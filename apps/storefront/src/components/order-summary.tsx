import type { ReactNode } from "react";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { CheckoutSessionItemSummary } from "@/lib/runtime-api";
import type { Dictionary } from "@/messages/en";
import { LineThumb } from "./line-thumb";

/**
 * The markup the checkout's order summary and the thank-you page's order summary share. Pure
 * presentation (no hooks, no data of its own): the checkout keeps its logic (shipping quotes, the
 * discount-code form, draft invoices) and composes these pieces, the receipt composes the same ones
 * over its static totals, so the two cannot drift apart.
 */

/**
 * The lines: a 64px thumbnail with its quantity badge, the title, the muted variant and the line
 * price at the end. `isolate` wraps the shopper-facing text (a product title or variant is
 * merchant text, possibly Latin inside Arabic) in `<bdi dir="auto">`; the checkout leaves it off so
 * its markup stays exactly what it was.
 */
export function OrderSummaryLines({
  items,
  currency,
  locale,
  t,
  isolate = false,
}: {
  readonly items: readonly CheckoutSessionItemSummary[];
  readonly currency: string;
  readonly locale: Locale;
  readonly t: Dictionary;
  readonly isolate?: boolean;
}) {
  return (
    <ul className="flex flex-col gap-3">
      {items.map((item, index) => (
        <li key={`${item.productId}-${item.variantId ?? index}`} className="flex gap-3 text-sm">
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
            {isolate ? (
              <bdi dir="auto" className="truncate font-medium">
                {item.title ?? item.productId}
              </bdi>
            ) : (
              <span className="truncate font-medium">{item.title ?? item.productId}</span>
            )}
            {item.variantTitle != null &&
              (isolate ? (
                <bdi dir="auto" className="text-muted-foreground text-xs">
                  {item.variantTitle}
                </bdi>
              ) : (
                <span className="text-muted-foreground text-xs">{item.variantTitle}</span>
              ))}
          </span>
          <span className="tabular-nums">
            {formatCurrency(locale, item.unitPriceAmountMinor * item.quantity, currency)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** One money line of the summary: a muted label and its value, as a `div > dt + dd` of a `<dl>`. */
export function SummaryRow({
  label,
  value,
  muted = false,
}: {
  readonly label: ReactNode;
  readonly value: ReactNode;
  readonly muted?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className={muted ? "text-muted-foreground text-xs" : "tabular-nums"}>{value}</dd>
    </div>
  );
}

/** An amount with its currency code in a muted prefix, like Shopify's total. */
export function CurrencyAmount({
  currency,
  locale,
  amountMinor,
}: {
  readonly currency: string;
  readonly locale: Locale;
  readonly amountMinor: number;
}) {
  const formatted = formatCurrency(locale, amountMinor, currency);
  const currencyPart = new Intl.NumberFormat(locale, { style: "currency", currency })
    .formatToParts(0)
    .find((part) => part.type === "currency")?.value;
  const codeIndex = currencyPart === currency ? formatted.indexOf(currency) : -1;
  const amount =
    codeIndex < 0
      ? formatted
      : formatted.slice(0, codeIndex).replace(/\s+$/, "") +
        formatted.slice(codeIndex + currency.length).replace(/^\s+/, "");
  return (
    <>
      <span className="text-muted-foreground text-xs font-normal">{currency}</span> {amount}
    </>
  );
}

/** The bordered total row that closes the summary's `<dl>`: bold label, currency code, amount. */
export function OrderSummaryTotal({
  label,
  currency,
  locale,
  amountMinor,
}: {
  readonly label: ReactNode;
  readonly currency: string;
  readonly locale: Locale;
  readonly amountMinor: number;
}) {
  return (
    <div className="border-border mt-1 flex items-baseline justify-between border-t pt-3">
      <dt className="text-base font-semibold">{label}</dt>
      <dd className="text-xl font-semibold">
        <CurrencyAmount currency={currency} locale={locale} amountMinor={amountMinor} />
      </dd>
    </div>
  );
}
