import { filled, flag, isRecord, positive, count, shape } from "@/lib/returns/check";

/**
 * Wave 3b-2a — what the API says about one refund: the order's unconfirmed one, and the answers to refunding, checking
 * and settling. A body that says none of this is an unknown result, never a paid refund. Client-safe.
 */

/** A refund that was sent to the provider and whose outcome nobody knows yet. */
export interface UnconfirmedRefundDto {
  readonly refundId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly sentAt: string;
  readonly provider: string;
  /** Long enough ago for staff to settle it. Time only, not permission. */
  readonly canSettle: boolean;
}

const unconfirmedRefund = shape({
  refundId: filled,
  amountMinor: positive,
  currency: filled,
  sentAt: filled,
  provider: filled,
  canSettle: flag,
});

export function isUnconfirmedRefundDto(value: unknown): value is UnconfirmedRefundDto {
  return unconfirmedRefund(value);
}

export interface RefundPaidAnswer {
  readonly refundId: string;
  readonly refundedMinor: number;
}
/** An order that never had a linked payment: the API only records that it was refunded. */
export interface RefundRecordedAnswer {
  readonly orderId: string;
  readonly status: string;
}
export interface RefundUnconfirmedAnswer {
  readonly state: "unconfirmed";
  readonly refundId: string;
  readonly amountMinor: number;
  readonly currency: string;
}
export type RefundAnswer = RefundPaidAnswer | RefundRecordedAnswer | RefundUnconfirmedAnswer;

const paid = shape({ refundId: filled, refundedMinor: count });
const sent = shape({ refundId: filled, amountMinor: positive, currency: filled });

export function refundAnswer(orderId: string) {
  return (value: unknown): value is RefundAnswer => {
    if (!isRecord(value)) return false;
    if (value["state"] !== undefined) return value["state"] === "unconfirmed" && sent(value);
    return paid(value) || (value["orderId"] === orderId && value["status"] === "refunded");
  };
}

/** The refund page's route: money that moved, or a refund nobody has confirmed. Nothing else is an answer. */
export function refundUnitsAnswer(
  value: unknown,
): value is RefundPaidAnswer | RefundUnconfirmedAnswer {
  if (!isRecord(value)) return false;
  if (value["state"] !== undefined) return value["state"] === "unconfirmed" && sent(value);
  return paid(value);
}

export function isRefundUnconfirmed(answer: RefundAnswer): answer is RefundUnconfirmedAnswer {
  return "state" in answer;
}

/** What a check or a settlement found: the refund's real state, and who decided it. */
export interface RefundSettlementAnswer {
  readonly refundId: string;
  readonly state: "completed" | "refused" | "unconfirmed";
  readonly settledBy: "provider" | "staff" | "none";
}

const STATES: readonly unknown[] = ["completed", "refused", "unconfirmed"];
const DECIDERS: readonly unknown[] = ["provider", "staff", "none"];

export function refundSettlementAnswer(refundId: string) {
  return (value: unknown): value is RefundSettlementAnswer =>
    isRecord(value) &&
    value["refundId"] === refundId &&
    STATES.includes(value["state"]) &&
    DECIDERS.includes(value["settledBy"]);
}
