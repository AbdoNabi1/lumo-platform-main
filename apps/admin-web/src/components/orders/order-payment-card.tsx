import type { ReactNode } from "react";
import { Card, CardContent, CardHeader, CardTitle, Skeleton } from "@platform/ui";
import type { OrderDetailDto, OrderRefundDto } from "@/lib/api/orders";
import { fetchPaymentIntent } from "@/lib/api/payments";
import { formatCurrency, formatLongDate, formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { isolateName } from "@/lib/orders/order-timeline";
import { refundLines, restockNotes } from "@/lib/orders/refund-line";
import { refundSourceLabel } from "@/lib/orders/refund-source-label";
import { paymentMethodLabel } from "@/lib/payment-method-label";
import type { Dictionary } from "@/messages/en";
import { CodCollectionForm } from "./cod-collection-form";
import { MarkPaidDialog } from "./mark-paid-dialog";
import { OrderPaymentStatusBadge } from "./order-status-badge";

/** A payment in one of these states can never be collected, whatever its amounts say. */
const CLOSED_PAYMENT_STATUSES: ReadonlySet<string> = new Set([
  "captured",
  "refunded",
  "partially_refunded",
  "closed",
  "cancelled",
  "expired",
  "failed",
]);

/** The money had come in, whatever went back since. */
const PAID_STATUSES: ReadonlySet<string> = new Set(["paid", "partially_refunded", "refunded"]);

/** "3 items" / "منتجين" — the plural form comes from the locale's own rules. */
function itemsNote(count: number, locale: Locale, t: Dictionary): string {
  const category = new Intl.PluralRules(locale).select(count);
  return t.ordersPage.itemCount[category].replace("{count}", formatNumber(locale, count));
}

/**
 * The payment card, like Shopify's: titled with the payment status, then Subtotal ("3 items"),
 * Shipping (the method), Taxes and a bold Total, a divider, "Paid by customer" and — while payment is
 * pending — the Balance still owed. Phase 2: one Discount line per discount, with its code (or an
 * automatic discount's title) beside it — Shopify's "Discount SALE10"; a shipping discount is its own
 * line, since Shipping shows the rate before it. Under it, how the customer pays, and the one action
 * that fits:
 *
 * - a cash-on-delivery payment not yet collected → "Mark as paid" (the confirmed collection, with its
 *   confirm, `confirmCodCollectionAction`);
 * - an order with NO payment linked, still `placed` → "Mark as paid" asking for a payment reference
 *   (`markOrderPaidAction`, which only works for a `placed` order and a payment Payments can verify);
 * - nothing otherwise — never a button that can only fail.
 *
 * `paymentRef` IS the `PaymentIntent` id (see `apps/runtime`'s `hasCapturedPayment`), resolved here
 * against Payments for the captured amount. An async Server Component in its own `<Suspense>` boundary
 * so a slow or failed Payments lookup never blocks the rest of the order — the totals still render.
 */
export async function OrderPaymentCard({
  order,
  t,
  locale,
  canMarkCashReceived = false,
  timeZone,
}: {
  readonly order: OrderDetailDto;
  readonly t: Dictionary;
  readonly locale: Locale;
  /**
   * `payments:confirm_cod_collection` (admins). Needed for a pending staff-recorded (`manual`)
   * payment: a draft's "Mark as paid" whose settling step failed is finished here (Task 9 I-1).
   */
  readonly canMarkCashReceived?: boolean;
  /** The shop's time zone, so a refund's date is the shop's calendar day; the runtime's own when absent. */
  readonly timeZone?: string;
}) {
  const intent = order.paymentRef === null ? null : await fetchPaymentIntent(order.paymentRef);
  const payment = intent?.outcome === "ok" ? intent.paymentIntent : null;

  const currency = order.totals?.currency ?? order.currency;
  const total = order.totals?.totalMinor ?? order.totalMinor;
  const money = (amountMinor: number) => formatCurrency(locale, amountMinor, currency);
  const itemCount = order.items.reduce((sum, item) => sum + item.quantity, 0);
  // Plan 3C: the rate's recorded name when there is one; an older order's method key has its own label.
  const shippingMethodName =
    order.totals?.shippingName != null && order.totals.shippingName !== ""
      ? order.totals.shippingName
      : order.shippingMethod === null
        ? null
        : ((t.shippingMethodLabel as Record<string, string>)[order.shippingMethod] ??
          order.shippingMethod);
  // Plan 3C: prices that include tax carry it inside the total, so it is a note under the total, not an
  // extra line; with none collected there is nothing to note.
  const taxIncluded = order.totals?.taxIncluded === true;

  // What the customer has paid: the captured amount when Payments says so; a legacy paid order with no
  // intent to ask was paid in full; otherwise nothing.
  const paid = payment?.capturedAmountMinor ?? (PAID_STATUSES.has(order.paymentStatus) ? total : 0);
  const pending = order.paymentStatus === "pending";
  const balance = Math.max(total - paid, 0);

  const collectable =
    pending &&
    payment !== null &&
    // A pending `manual` intent (a draft's Mark as paid that stopped half-way) settles through the same
    // confirmed collection — admin-only, like the route behind it.
    (payment.provider === "cod" || (payment.provider === "manual" && canMarkCashReceived)) &&
    payment.capturedAmountMinor < payment.amountMinor &&
    !CLOSED_PAYMENT_STATUSES.has(payment.status);
  const canMarkWithReference = pending && order.paymentRef === null && order.status === "placed";

  // Wave 3b-1a: the order's own money record. Net payment is the ORDER's total minus what its recorded
  // refunds sum to (never below zero) — independent of the linked Payments fetch and of "Paid by
  // customer", because records can span more than the one linked intent. Absent fields (an older API)
  // or no records: no section, no net line, and the Payments-sourced "Refunded" line below stays.
  const refunds = order.refunds ?? [];
  const hasRefunds = refunds.length > 0;
  const refundedMinor =
    order.refundedMinor ?? refunds.reduce((sum, refund) => sum + refund.amountMinor, 0);
  const netPayment = Math.max(total - refundedMinor, 0);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <OrderPaymentStatusBadge status={order.paymentStatus} t={t} />
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <dl className="flex flex-col gap-2 text-sm">
          {order.totals !== null && (
            <>
              <Line
                label={t.orderPage.paymentSubtotal}
                note={itemsNote(itemCount, locale, t)}
                value={money(order.totals.subtotalMinor)}
              />
              <Line
                label={t.orderPage.paymentShipping}
                note={shippingMethodName}
                value={money(order.totals.shippingMinor)}
              />
              {!taxIncluded && (
                <Line label={t.orderPage.paymentTaxes} value={money(order.totals.taxMinor)} />
              )}
              {(order.totals.discounts ?? []).length > 0
                ? (order.totals.discounts ?? []).map((discount, index) => (
                    <Line
                      key={`${discount.code ?? discount.title}-${index}`}
                      label={t.orderPage.paymentDiscount}
                      note={discount.code ?? discount.title}
                      value={money(-discount.amountMinor)}
                    />
                  ))
                : order.totals.discountMinor > 0 && (
                    <Line
                      label={t.orderPage.paymentDiscount}
                      value={money(-order.totals.discountMinor)}
                    />
                  )}
            </>
          )}
          <Line label={t.orderPage.paymentTotal} value={money(total)} strong />
        </dl>
        {order.totals !== null && taxIncluded && order.totals.taxMinor > 0 && (
          <p className="text-muted-foreground text-sm">
            {t.orderPage.paymentTaxesIncluded.replace("{tax}", money(order.totals.taxMinor))}
          </p>
        )}

        <dl className="border-border flex flex-col gap-2 border-t pt-4 text-sm">
          <Line label={t.orderPage.paidByCustomer} value={money(paid)} />
          {pending && <Line label={t.orderPage.balance} value={money(balance)} strong />}
        </dl>

        {hasRefunds && (
          <section
            aria-labelledby={`order-refunds-${order.id}`}
            className="border-border flex flex-col gap-2 border-t pt-4 text-sm"
          >
            <h3 id={`order-refunds-${order.id}`} className="font-medium">
              {t.orderPage.paymentRefundsTitle}
            </h3>
            <dl className="flex flex-col gap-2">
              {refunds.map((refund) => (
                <Line
                  key={refund.id}
                  below={<RefundDetail refund={refund} items={order.items} money={money} t={t} />}
                  label={<bdi dir="auto">{refundSourceLabel(refund.source, t)}</bdi>}
                  note={
                    <time dateTime={refund.refundedAt} dir="ltr">
                      {formatLongDate(locale, refund.refundedAt, timeZone)}
                    </time>
                  }
                  value={<span dir="ltr">{money(refund.amountMinor)}</span>}
                />
              ))}
              <Line
                label={t.orderPage.netPayment}
                value={<span dir="ltr">{money(netPayment)}</span>}
                strong
              />
            </dl>
          </section>
        )}

        <dl className="border-border flex flex-col gap-2 border-t pt-4 text-sm">
          <Line
            label={t.orderPage.paymentMethodLine}
            value={paymentMethodLabel(order.paymentProvider, t)}
          />
          {!hasRefunds && payment !== null && payment.refundedAmountMinor > 0 && (
            <Line
              label={t.orderDetail.paymentRefunded}
              value={money(payment.refundedAmountMinor)}
            />
          )}
          {payment?.pspReference != null && (
            <Line
              label={t.orderDetail.paymentReference}
              value={<span className="font-mono text-xs">{payment.pspReference}</span>}
            />
          )}
        </dl>
        {intent !== null && intent.outcome !== "ok" && (
          <p className="text-muted-foreground text-sm">{t.orderDetail.paymentUnavailable}</p>
        )}

        {collectable && payment !== null && (
          <CodCollectionForm
            orderId={order.id}
            paymentIntentId={payment.id}
            confirmMessage={(payment.provider === "manual"
              ? t.orderDetail.confirmPaymentRecorded
              : t.orderDetail.confirmCashReceived
            ).replace("{amount}", formatCurrency(locale, payment.amountMinor, payment.currency))}
            t={t}
          />
        )}
        {canMarkWithReference && <MarkPaidDialog orderId={order.id} t={t} />}
      </CardContent>
    </Card>
  );
}

/** What a refund made on the refund page was for; nothing for any other. */
function RefundDetail({
  refund,
  items,
  money,
  t,
}: {
  readonly refund: OrderRefundDto;
  readonly items: OrderDetailDto["items"];
  readonly money: (amountMinor: number) => string;
  readonly t: Dictionary;
}) {
  const { detail } = refund;
  if (detail === undefined) return null;
  const k = t.orderPage;
  const author = isolateName(detail.staffName ?? t.orderTimeline.staff);
  return (
    <span className="text-muted-foreground flex flex-col break-words text-xs">
      <span>{k.refundBy.replace("{author}", () => author)}</span>
      {refundLines(refund, items).map((line) => (
        <bdi key={line} dir="auto">
          {line}
        </bdi>
      ))}
      {restockNotes(refund, items, t).map((note) => (
        <span key={note} dir="auto">
          {note}
        </span>
      ))}
      {detail.shippingMinor > 0 && (
        <span>{k.refundShipping.replace("{amount}", () => money(detail.shippingMinor))}</span>
      )}
      {detail.reason !== null && (
        <span dir="auto" className="whitespace-pre-wrap">
          {detail.reason}
        </span>
      )}
      {!detail.notifyCustomer && <span>{k.refundNotNotified}</span>}
    </span>
  );
}

function Line({
  label,
  note,
  value,
  strong = false,
  below,
}: {
  readonly label: ReactNode;
  readonly note?: ReactNode;
  readonly value: ReactNode;
  readonly strong?: boolean;
  /** Smaller text under the label. */
  readonly below?: ReactNode;
}) {
  return (
    <div
      className={
        strong
          ? "flex items-baseline justify-between gap-3 text-base font-semibold"
          : "flex items-baseline justify-between gap-3"
      }
    >
      <dt className={strong ? "" : "text-muted-foreground min-w-0"}>
        {label}
        {note != null && note !== "" && (
          <span className="text-muted-foreground ms-2 text-xs font-normal">{note}</span>
        )}
        {below}
      </dt>
      <dd className="tabular-nums">{value}</dd>
    </div>
  );
}

export function OrderPaymentCardSkeleton({ t }: { readonly t: Dictionary }) {
  return (
    <Card aria-busy="true">
      <CardHeader>
        <CardTitle>{t.orderDetail.payment}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-3/4" />
      </CardContent>
    </Card>
  );
}
