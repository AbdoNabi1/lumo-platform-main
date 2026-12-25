import {
  canRefundOrder,
  classifyRefundSource,
  derivePaymentStatus,
  refundableBalanceMinor,
  refundTotalsOf,
  sumCompletedMinor,
  type Order,
  type OrderController,
  type OrderPaymentStatus,
} from "@platform/orders";
import { refundHoldsCapacity, type PaymentController } from "@platform/payments";
import { logger } from "@platform/utils";
import type { AdminResponse } from "./admin-response";
import { refundFactsUnavailable } from "./refund-facts-unavailable";

/** The money side of refunding an order, shared by the whole-balance route and the refund page. */

export type RefundPayments = Pick<PaymentController, "getPaymentIntent" | "refundLifecycle">;

/** What the refund needs from the entities the two contexts answer with; anything else is not read. */
export interface OrderForRefund {
  readonly id: { toString(): string };
  readonly status: string;
  readonly paymentRef?: string;
  readonly history: Order["history"];
  totalAmount(): { readonly amountMinor: number };
}
/** One refund of the intent, as the intent's own entity lists it (only what the route reads). */
export interface RefundOfIntent {
  readonly id: { toString(): string };
  readonly status: string;
  readonly idempotencyKey?: string;
  readonly amount: { readonly amountMinor: number; readonly currency: string };
  readonly occurredAt: Date;
  /** Set once it was sent to the provider; a `pending` refund with it set is unconfirmed. */
  readonly sentAt?: Date;
}
export interface IntentForRefund {
  readonly orderRef: string;
  readonly status: { readonly value: string };
  readonly amount: { readonly amountMinor: number; readonly currency: string };
  /** What can still be refunded at `now` (captured − the refunds that hold money), Payments' one definition. */
  refundableMinorAt(now: Date): number;
  readonly refunds: readonly RefundOfIntent[];
}

/** Intent statuses whose remainder can still be refunded (round 0 #20). */
const REFUNDABLE_INTENT_STATUSES: ReadonlySet<string> = new Set(["captured", "partially_refunded"]);

/** Every 409 of this route is flat `{ message, code }`; a refusal to refund is `NOT_REFUNDABLE`. */
export function notRefundable(message: string): AdminResponse {
  return { status: 409, body: { message, code: "NOT_REFUNDABLE" } };
}

/**
 * The money moved (Payments answered 200) but the order could not be told synchronously, or the refund
 * could not be read back. This is NOT a success and NOT proof the money did not move: the refund-completed
 * consumer / history backfill record it independently, the caller refreshes the order.
 */
export function refundNotRecorded(): AdminResponse {
  return {
    status: 500,
    body: {
      message:
        "The refund was completed but could not be recorded on the order yet. Refresh the order shortly.",
      code: "REFUND_NOT_RECORDED",
    },
  };
}

export interface UnconfirmedRefund {
  readonly refundId?: string;
  readonly amountMinor?: number;
  readonly currency?: string;
}

export const unconfirmedRefundOf = (refund: RefundOfIntent): UnconfirmedRefund => ({
  refundId: refund.id.toString(),
  amountMinor: refund.amount.amountMinor,
  currency: refund.amount.currency,
});

/**
 * A refund on this payment is not known to be paid or not: this request's own one when it carried no
 * `attemptId` (its caller is a web build that reads ANY 2xx as done, M8, N9), or another one that has to be
 * settled first (M6).
 */
export function refundUnconfirmed({
  refundId,
  amountMinor,
  currency,
}: UnconfirmedRefund): AdminResponse {
  return {
    status: 409,
    body: {
      code: "REFUND_UNCONFIRMED",
      message:
        "We couldn't confirm whether this refund was paid. Check your payment provider before doing anything else.",
      refundId,
      amountMinor,
      currency,
    },
  };
}

/** This attempt was refused; the same attempt can never pay. */
export const REFUND_REFUSED: AdminResponse = {
  status: 409,
  body: {
    code: "REFUND_REFUSED",
    message: "The payment provider refused the refund. No money was returned.",
  },
};

export const PAYMENT_UNAVAILABLE: AdminResponse = {
  status: 502,
  body: { message: "The refund could not be completed" },
};

/** The base of every key this route mints for an order: `${orderId}:order-refund[:<attemptId>|:n]` (and the legacy unsuffixed one). */
export const orderRefundKeyBase = (orderId: string): string => `${orderId}:order-refund`;

/**
 * Tells the order about a refund Payments completed, and answers the caller. Safe to repeat: the recorder
 * inserts once per Payments refund id.
 */
export async function recordCompletedRefund(
  orders: OrderController,
  { tenantId, orderId }: Parameters<OrderController["refund"]>[0],
  order: OrderForRefund,
  completed: RefundOfIntent,
): Promise<AdminResponse> {
  const refundId = completed.id.toString();
  if (order.paymentRef === undefined) return refundNotRecorded();
  let recorded: AdminResponse;
  try {
    recorded = await orders.recordRefund({
      tenantId,
      orderId,
      paymentIntentId: order.paymentRef,
      paymentRefundId: refundId,
      amountMinor: completed.amount.amountMinor,
      currency: completed.amount.currency,
      refundedAt: completed.occurredAt,
      source: classifyRefundSource(completed.idempotencyKey, orderId),
    });
  } catch (error) {
    logger.error("order refund: recording the completed refund failed", {
      tenantId,
      orderId,
      refundId,
      error: error instanceof Error ? error.message : String(error),
    });
    return refundNotRecorded();
  }
  if (recorded.status !== 200) {
    logger.error("order refund: the recorder refused a completed refund", {
      tenantId,
      orderId,
      refundId,
      status: recorded.status,
    });
    return refundNotRecorded();
  }
  const outcome = recorded.body as { readonly recorded: boolean; readonly reason?: string };
  if (!outcome.recorded && outcome.reason !== "duplicate") {
    // Acknowledged anomaly (order not found / currency mismatch): countable, never retried, still a refund.
    logger.warn("orders.refund_record.acknowledged_anomaly", {
      tenantId,
      orderId,
      refundId,
      reason: outcome.reason,
    });
  }
  return {
    status: 200,
    body: {
      orderId,
      status: order.status,
      refundId,
      refundedMinor: completed.amount.amountMinor,
    },
  };
}

/** An order and what its money record says: every refund starts from these facts. */
export interface OrderMoney {
  readonly order: OrderForRefund;
  readonly completedMinor: number;
  readonly paymentStatus: OrderPaymentStatus;
}

/** Reads them; a refusal when the order is not there or its refund records cannot be read. */
export async function readOrderMoney(
  orders: OrderController,
  { tenantId, orderId }: { readonly tenantId: string; readonly orderId: string },
): Promise<{ readonly money: OrderMoney } | { readonly refusal: AdminResponse }> {
  const found = await orders.getOrder({ tenantId, orderId });
  if (found.status !== 200) return { refusal: found };
  const order = found.body as OrderForRefund;

  let records: AdminResponse;
  try {
    records = await orders.orderRefunds({ tenantId, orderId });
  } catch (error) {
    logger.error("order refund: refund records read failed", {
      tenantId,
      orderId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { refusal: refundFactsUnavailable() };
  }
  if (records.status !== 200 || !Array.isArray(records.body))
    return { refusal: refundFactsUnavailable() };
  const completedMinor = sumCompletedMinor(records.body as readonly { amountMinor: number }[]);
  const paymentStatus = derivePaymentStatus(order.history, refundTotalsOf(order, completedMinor));

  return { money: { order, completedMinor, paymentStatus } };
}

/** The order's linked payment, read once and authoritatively. */
export async function readIntentOf(
  payments: RefundPayments,
  {
    tenantId,
    orderId,
    paymentRef,
  }: { readonly tenantId: string; readonly orderId: string; readonly paymentRef: string },
): Promise<{ readonly intent: IntentForRefund } | { readonly refusal: AdminResponse }> {
  let read: AdminResponse;
  try {
    read = await payments.getPaymentIntent({ tenantId, paymentIntentId: paymentRef });
  } catch (error) {
    logger.error("order refund: payment read failed", {
      tenantId,
      orderId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { refusal: refundFactsUnavailable() };
  }
  if (read.status !== 200)
    return { refusal: notRefundable("The order's payment could not be found") };
  return { intent: read.body as IntentForRefund };
}

/** What a NEW refund may return at most, or why none can start now. */
export function newRefundBalance(
  { order, completedMinor, paymentStatus }: OrderMoney,
  intent: IntentForRefund,
  now: Date,
): { readonly balanceMinor: number } | { readonly refusal: AdminResponse } {
  const pending = intent.refunds.filter((refund) => refund.status === "pending");
  const unconfirmed = pending.find((refund) => refund.sentAt !== undefined);
  if (unconfirmed !== undefined)
    return { refusal: refundUnconfirmed(unconfirmedRefundOf(unconfirmed)) };
  if (!REFUNDABLE_INTENT_STATUSES.has(intent.status.value)) {
    return {
      refusal: notRefundable(
        "The order's payment has not been captured, so there is nothing to refund",
      ),
    };
  }
  const balance = refundableBalanceMinor({
    paymentStatus,
    hasPaymentRef: true,
    totalMinor: order.totalAmount().amountMinor,
    completedMinor,
    intentRemainingMinor: intent.refundableMinorAt(now),
  });
  if (!canRefundOrder(balance, paymentStatus)) {
    const holding = pending.find((refund) => refundHoldsCapacity(refund, now));
    return {
      refusal:
        holding !== undefined && canRefundOrder(holding.amount.amountMinor, paymentStatus)
          ? refundUnconfirmed(unconfirmedRefundOf(holding))
          : notRefundable("Nothing left to refund on this order"),
    };
  }
  return { balanceMinor: balance };
}

/** Payments answered "paid": reads the refund back and tells the order. */
export async function finishPaidRefund(
  orders: OrderController,
  payments: RefundPayments,
  input: { readonly tenantId: string; readonly orderId: string },
  order: OrderForRefund,
  paymentRef: string,
  answer: AdminResponse,
): Promise<AdminResponse> {
  const { tenantId, orderId } = input;
  // From here the money has moved: every failure is "not recorded yet", never a success and never "nothing happened".
  const { refundId } = answer.body as { readonly refundId?: string };
  if (refundId === undefined) return refundNotRecorded();
  let completed: RefundOfIntent | undefined;
  try {
    const reread = await payments.getPaymentIntent({ tenantId, paymentIntentId: paymentRef });
    if (reread.status === 200) {
      completed = (reread.body as IntentForRefund).refunds.find(
        (refund) => refund.id.toString() === refundId,
      );
    }
  } catch {
    completed = undefined;
  }
  if (completed === undefined || completed.status !== "completed") {
    logger.error("order refund: completed refund could not be read back", {
      tenantId,
      orderId,
      refundId,
    });
    return refundNotRecorded();
  }

  return recordCompletedRefund(orders, input, order, completed);
}
