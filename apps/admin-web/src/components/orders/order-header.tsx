import Link from "next/link";
import { ArrowLeftIcon } from "lucide-react";
import { Badge, Button } from "@platform/ui";
import type { OrderDetailDto } from "@/lib/api/orders";
import { formatClockTime, formatCurrency, formatLongDate } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { canCancelFrom } from "@/lib/order-lifecycle";
import { orderCancelFacts } from "@/lib/orders/cancel";
import { orderEditBlockOf } from "@/lib/orders/order-edit";
import type { Dictionary } from "@/messages/en";
import { refundHref } from "@/lib/orders/refund-href";
import { ORDER_TITLE_ID } from "./order-focus";
import { OrderMoreActions, OrderRefundButton } from "./order-header-actions";
import { OrderFulfillmentStatusBadge, OrderPaymentStatusBadge } from "./order-status-badge";
import type { ReturnIdentity } from "./returns/operation-types";

/**
 * The order page header, like Shopify's: a back arrow, the short number, the payment and fulfillment
 * badges, and "October 9, 2026 at 8:27 pm from Online Store" under them; Refund and "More actions" on
 * the end side. The refund button is enabled only when the backend says the order is refundable
 * (`order.canRefund`, which an older API sends as `refundable`: money left on a captured payment), so it
 * never offers a call that can only fail. Its confirmation names the amount and, for cash on delivery, says the merchant returns the
 * cash themselves — the platform only records it.
 */
export function OrderHeader({
  order,
  t,
  locale,
  canArchive = false,
  mayRefund = true,
  mayCancel = true,
  mayEdit = false,
  identity,
}: {
  readonly order: OrderDetailDto;
  readonly t: Dictionary;
  readonly locale: Locale;
  /** `orders:archive`, from the session's role on the server; no Archive / Unarchive when false. */
  readonly canArchive?: boolean;
  /** `orders:refund`, from the session's role on the server; no Refund at all when false. */
  readonly mayRefund?: boolean;
  /** `orders:cancel`, from the session's role on the server; no Cancel order at all when false. */
  readonly mayCancel?: boolean;
  /** `orders:edit`, from the session's role on the server; neither Edit nor why not when false. */
  readonly mayEdit?: boolean;
  /** The account the page was opened with: a refund or a cancellation is sent only under it. */
  readonly identity?: ReturnIdentity;
}) {
  const placedAt = new Date(order.createdAt);
  const placed = t.orderPage.placedFromStore
    .replace("{date}", formatLongDate(locale, order.createdAt))
    .replace("{time}", formatClockTime(locale, placedAt));

  // Wave 3b-1a: once the API reports the refundable balance the confirmation names what is LEFT (a
  // partly refunded order must not promise the whole total back); an older API keeps today's copy.
  const confirmRefundLine =
    order.refundableBalanceMinor === undefined
      ? t.orderPage.confirmRefund.replace(
          "{amount}",
          formatCurrency(locale, order.totalMinor, order.currency),
        )
      : t.orderPage.confirmRefundRemaining.replace(
          "{amount}",
          formatCurrency(locale, order.refundableBalanceMinor, order.currency),
        );
  const confirmRefund = [
    confirmRefundLine,
    ...(order.paymentProvider === "cod" ? [t.orderPage.confirmRefundCash] : []),
    // Final review M-3: a "Mark as paid" payment is returned outside Morbeh too.
    ...(order.paymentProvider === "manual" ? [t.orderPage.confirmRefundManual] : []),
  ].join("\n\n");

  // Wave 3b-4a: an order that is closed, has no totals, or an API that says nothing is offered nothing at all.
  const edit = mayEdit ? order.edit : undefined;
  const blockedBy = edit?.allowed === false ? orderEditBlockOf(edit.blockedBy) : undefined;
  const editBlocked =
    blockedBy === undefined || blockedBy === "closed" || blockedBy === "unsupported"
      ? undefined
      : t.orderEdit.blocked[blockedBy];

  return (
    <header className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <Button variant="ghost" size="sm" asChild className="-ms-2 mb-2">
          <Link href="/orders">
            <ArrowLeftIcon aria-hidden="true" className="rtl:-scale-x-100" />
            {t.orderDetail.back}
          </Link>
        </Button>
        <div className="flex flex-wrap items-center gap-3">
          <h1 id={ORDER_TITLE_ID} tabIndex={-1} className="text-2xl font-semibold tracking-tight">
            #{order.orderNumber}
          </h1>
          <OrderPaymentStatusBadge status={order.paymentStatus} t={t} />
          <OrderFulfillmentStatusBadge status={order.fulfillmentStatus} t={t} />
          {order.archivedAt ? <Badge variant="neutral">{t.ordersPage.archivedBadge}</Badge> : null}
        </div>
        <p className="text-muted-foreground mt-1 text-sm">{placed}</p>
      </div>
      <div className="flex flex-wrap items-start gap-2">
        {edit?.allowed === true && (
          <Button asChild variant="outline">
            <Link href={`/orders/${order.id}/edit`}>{t.orderEdit.action}</Link>
          </Button>
        )}
        {mayRefund && (
          <OrderRefundButton
            orderId={order.id}
            enabled={order.canRefund ?? order.refundable}
            confirmMessage={confirmRefund}
            href={refundHref(order)}
            {...(identity === undefined ? {} : { identity })}
            balanceMinor={order.refundableBalanceMinor}
            blocked={order.unconfirmedRefund !== undefined}
            t={t}
          />
        )}
        <OrderMoreActions
          orderId={order.id}
          canArchive={canArchive}
          canCancel={mayCancel && canCancelFrom(order.status)}
          cancel={mayCancel ? orderCancelFacts(order) : undefined}
          archived={Boolean(order.archivedAt)}
          {...(editBlocked === undefined ? {} : { editBlocked })}
          {...(identity === undefined ? {} : { identity })}
          locale={locale}
          t={t}
        />
      </div>
    </header>
  );
}
