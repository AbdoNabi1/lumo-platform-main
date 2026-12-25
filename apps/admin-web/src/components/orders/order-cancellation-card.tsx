import { Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import type { OrderDetailDto } from "@/lib/api/orders";
import { formatCurrency, formatLongDate } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { latePaymentOf } from "@/lib/orders/late-payment";
import type { Dictionary } from "@/messages/en";
import { sentence } from "./returns/sentence";

const TITLE_ID = "order-cancellation-title";

/**
 * Wave 3b-3 — a cancelled order: who cancelled it, when and why (for staff only), and the money that still has to go
 * back or that came after the cancellation. Without a record of who did it, it is there for the money alone.
 */
export function OrderCancellationCard({
  order,
  t,
  locale,
  timeZone,
  mayRefund,
}: {
  readonly order: OrderDetailDto;
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly timeZone?: string;
  /** `orders:refund`: whether the page has a Refund button to point at. */
  readonly mayRefund: boolean;
}) {
  const k = t.orderCancel;
  const { cancellation, currency } = order;
  // `history` is missing only in an answer this build does not know
  const late = latePaymentOf(order.history ?? []);
  const cancelled =
    cancellation !== undefined || order.status === "cancelled" || late !== undefined;
  // while a refund is not confirmed nobody knows what is owed, and its own card says so
  const owedMinor =
    cancelled && order.unconfirmedRefund === undefined && (order.canRefund ?? order.refundable)
      ? (order.refundableBalanceMinor ?? 0)
      : 0;
  if (cancellation === undefined && owedMinor === 0 && late === undefined) return null;
  return (
    <Card role="region" aria-labelledby={TITLE_ID}>
      <CardHeader>
        <CardTitle as="h2" id={TITLE_ID}>
          {k.cardTitle}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 text-sm">
        {cancellation !== undefined && (
          <>
            <p>
              {sentence(cancellation.staffName === null ? k.cancelledOn : k.cancelledBy, {
                name: <bdi>{cancellation.staffName}</bdi>,
                date: (
                  <time dateTime={cancellation.at}>
                    {formatLongDate(locale, cancellation.at, timeZone)}
                  </time>
                ),
              })}
            </p>
            <p>
              {k.reason}:{" "}
              {(k.reasons as Record<string, string>)[cancellation.reason] ?? k.reasons.other}
            </p>
            {cancellation.note !== null && (
              <p dir="auto" className="whitespace-pre-wrap break-words">
                {cancellation.note}
              </p>
            )}
          </>
        )}
        {late !== undefined && (
          <p>
            {sentence(k.paidLate, {
              date: <time dateTime={late.at}>{formatLongDate(locale, late.at, timeZone)}</time>,
            })}
          </p>
        )}
        {owedMinor > 0 && (
          <p className="font-medium">
            {sentence(k.owed, {
              amount: (
                <bdi className="tabular-nums">{formatCurrency(locale, owedMinor, currency)}</bdi>
              ),
            })}
            {mayRefund && ` ${k.owedHint}`}
          </p>
        )}
      </CardContent>
    </Card>
  );
}
