import {
  canRefundOrder,
  derivePaymentStatus,
  refundableBalanceMinor,
  refundTotalsOf,
  sumCompletedMinor,
  type Order,
  type OrderPaymentStatus,
  type OrderRefundRecord,
  type OrderRefundSource,
} from "@platform/orders";
import type { PaymentIntent } from "@platform/payments";

/** One recorded refund as the order page lists it. `id` is the record's row id; the Payments refund id is not exposed. */
export interface OrderRefundDto {
  readonly id: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly source: OrderRefundSource;
  readonly refundedAt: string;
}

/** A refund that was sent and that nobody has confirmed: it may or may not have been paid. */
export interface UnconfirmedRefundDto {
  readonly refundId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly sentAt: string;
  readonly provider: string;
  /** Whether enough time has passed to settle it by hand; says nothing about the viewer's permission. */
  readonly canSettle: boolean;
}

/** The linked payment's unconfirmed refund, whoever made it (an order, a return, the payments route). */
export function unconfirmedRefundOf(
  intent: Pick<PaymentIntent, "unconfirmedRefund" | "provider">,
  now: Date,
): UnconfirmedRefundDto | undefined {
  const refund = intent.unconfirmedRefund;
  if (refund?.sentAt === undefined) return undefined;
  return {
    refundId: refund.id.toString(),
    amountMinor: refund.amount.amountMinor,
    currency: refund.amount.currency,
    sentAt: refund.sentAt.toISOString(),
    provider: intent.provider,
    canSettle: refund.canSettle(now),
  };
}

/** The money record's share of an order read: the shared status, what was refunded, what still can be. */
export interface OrderRefundFields {
  readonly paymentStatus: OrderPaymentStatus;
  /** Σ completed refunds recorded on the order (minor units, order currency); 0 when none. */
  readonly refundedMinor: number;
  /**
   * What can still be refunded: the linked intent's remainder while it is captured|partially_refunded,
   * 0 otherwise; a legacy order with no linked payment (status `paid`) = total - refundedMinor.
   */
  readonly refundableBalanceMinor: number;
  /** Money is left, the payment status is paid|partially_refunded, and no refund is unconfirmed (M6). */
  readonly canRefund: boolean;
  readonly refunds: readonly OrderRefundDto[];
  /** Absent when there is none, or when the payment could not be read. */
  readonly unconfirmedRefund?: UnconfirmedRefundDto;
}

/**
 * ONE place the order page's refund facts are computed (c2 §4 functions, no second formula).
 * `intentRemainingMinor` is the linked Payments intent's `refundableMinorAt(now)` while it is
 * captured|partially_refunded, else null (unreadable intent = balance 0, never a guess). The records
 * MUST come from a successful read; the caller refuses the request when they cannot be read.
 */
export function orderRefundFieldsOf(
  order: Order,
  records: readonly OrderRefundRecord[],
  intentRemainingMinor: number | null,
  unconfirmedRefund?: UnconfirmedRefundDto,
): OrderRefundFields {
  const completedMinor = sumCompletedMinor(records);
  const paymentStatus = derivePaymentStatus(order.history, refundTotalsOf(order, completedMinor));
  const hasPaymentRef = order.paymentRef !== undefined;
  // A legacy order without a linked payment is refundable only while its lifecycle status is `paid`
  // (the route's legacy path refuses everything else).
  const legacyRefundable = hasPaymentRef || order.status === "paid";
  const balance = legacyRefundable
    ? refundableBalanceMinor({
        paymentStatus,
        hasPaymentRef,
        totalMinor: order.totalAmount().amountMinor,
        completedMinor,
        intentRemainingMinor,
      })
    : 0;
  return {
    paymentStatus,
    refundedMinor: completedMinor,
    refundableBalanceMinor: balance,
    canRefund: unconfirmedRefund === undefined && canRefundOrder(balance, paymentStatus),
    refunds: records.map((record) => ({
      id: record.id,
      amountMinor: record.amountMinor,
      currency: record.currency,
      source: record.source,
      refundedAt: record.refundedAt.toISOString(),
    })),
    ...(unconfirmedRefund === undefined ? {} : { unconfirmedRefund }),
  };
}
