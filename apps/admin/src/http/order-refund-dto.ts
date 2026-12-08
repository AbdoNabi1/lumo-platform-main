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

/** One recorded refund as the order page lists it. `id` is the record's row id; the Payments refund id is not exposed. */
export interface OrderRefundDto {
  readonly id: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly source: OrderRefundSource;
  readonly refundedAt: string;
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
  /** `refundableBalanceMinor > 0` and the payment status is paid|partially_refunded. */
  readonly canRefund: boolean;
  readonly refunds: readonly OrderRefundDto[];
}

/**
 * ONE place the order page's refund facts are computed (c2 §4 functions, no second formula).
 * `intentRemainingMinor` is the linked Payments intent's `refundableMinor` while it is
 * captured|partially_refunded, else null (unreadable intent = balance 0, never a guess). The records
 * MUST come from a successful read; the caller refuses the request when they cannot be read.
 */
export function orderRefundFieldsOf(
  order: Order,
  records: readonly OrderRefundRecord[],
  intentRemainingMinor: number | null,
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
    canRefund: canRefundOrder(balance, paymentStatus),
    refunds: records.map((record) => ({
      id: record.id,
      amountMinor: record.amountMinor,
      currency: record.currency,
      source: record.source,
      refundedAt: record.refundedAt.toISOString(),
    })),
  };
}
