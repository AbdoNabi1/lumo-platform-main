import {
  canRefundOrder,
  derivePaymentStatus,
  refundableBalanceMinor,
  refundTotalsOf,
  sumCompletedMinor,
  type Order,
  type OrderPaymentStatus,
  type OrderRefundRecord,
  type OrderRefundRequestLine,
  type OrderRefundSource,
} from "@platform/orders";
import type { PaymentIntent } from "@platform/payments";
import type { OrderRefundRequestsView } from "../interfaces/order-refund-page.admin-controller";

/** One recorded refund as the order page lists it. `id` is the record's row id; the Payments refund id is not exposed. */
export interface OrderRefundDto {
  readonly id: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly source: OrderRefundSource;
  readonly refundedAt: string;
  /** Absent: made elsewhere, before wave 3b-2b, or the payment could not be read. */
  readonly detail?: OrderRefundDetailDto;
}

/** What staff chose on the refund page. For staff only: the reason is never shown to the customer. */
export interface OrderRefundDetailDto {
  readonly staffName: string | null;
  readonly reason: string | null;
  readonly shippingMinor: number;
  readonly notifyCustomer: boolean;
  readonly lines: readonly (Pick<OrderRefundRequestLine, "orderItemId" | "from" | "quantity"> & {
    /**
     * Absent: staff did not ask for these units back in stock. `quantity` is how many really went back; `null` for
     * the moment between the payment and the stock.
     */
    readonly restocked?: {
      readonly quantity: number | null;
      readonly warehouseName: string | null;
    };
  })[];
}

/** The staff's choices by Payments refund id; the two meet only in the refund's key. */
export function refundDetailsOf(
  intent: Pick<PaymentIntent, "refunds">,
  { requests, staffNames, warehouseNames }: OrderRefundRequestsView,
): ReadonlyMap<string, OrderRefundDetailDto> {
  const byKey = new Map(requests.map((request) => [request.refundKey, request]));
  return new Map(
    intent.refunds.flatMap((refund) => {
      const request = byKey.get(refund.idempotencyKey ?? "");
      if (request === undefined) return [];
      const { actorId, reason, shippingMinor, notifyCustomer, lines } = request;
      const detail: OrderRefundDetailDto = {
        staffName: staffNames.get(actorId) ?? null,
        reason,
        shippingMinor,
        notifyCustomer,
        lines: lines.map(({ orderItemId, from, quantity, restock }) => ({
          orderItemId,
          from,
          quantity,
          ...(restock === undefined
            ? {}
            : {
                restocked: {
                  quantity: restock.quantity,
                  warehouseName: warehouseNames.get(restock.warehouseId) ?? null,
                },
              }),
        })),
      };
      return [[refund.id.toString(), detail] as const];
    }),
  );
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
  details: ReadonlyMap<string, OrderRefundDetailDto> = new Map(),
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
    refunds: records.map((record) => {
      const detail = details.get(record.paymentRefundId ?? "");
      return {
        id: record.id,
        amountMinor: record.amountMinor,
        currency: record.currency,
        source: record.source,
        refundedAt: record.refundedAt.toISOString(),
        ...(detail === undefined ? {} : { detail }),
      };
    }),
    ...(unconfirmedRefund === undefined ? {} : { unconfirmedRefund }),
  };
}
