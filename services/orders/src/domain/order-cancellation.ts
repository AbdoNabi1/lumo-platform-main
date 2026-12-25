import { isOrderRefundUuid } from "./order-refund-record";

/** Why an order was cancelled, as Shopify lists it. For staff only. */
export const CANCEL_REASONS = [
  "customer",
  "inventory",
  "fraud",
  "declined",
  "staff",
  "other",
] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];

export const CANCEL_NOTE_MAX = 500;

/**
 * Who cancelled an order from its page, and why. One per order. An order cancelled another way (checkout, an older
 * build) has none. When its money is returned at once, the refund request has the same id as this attempt.
 */
export interface OrderCancellation {
  readonly orderId: string;
  /** The client's attempt id: a repeat of it gets the same answer. */
  readonly attemptId: string;
  readonly reason: CancelReason;
  /** A staff note. Never shown or mailed to the customer. */
  readonly note: string | null;
  readonly notifyCustomer: boolean;
  readonly actorId: string;
  readonly createdAt: Date;
}

/** Throws on a row the table would refuse. */
export function assertNewCancellation(row: OrderCancellation): void {
  const { note } = row;
  if (
    !isOrderRefundUuid(row.orderId) ||
    !isOrderRefundUuid(row.attemptId) ||
    !CANCEL_REASONS.includes(row.reason) ||
    (note !== null && (note.length === 0 || note.length > CANCEL_NOTE_MAX)) ||
    row.actorId.trim().length === 0
  ) {
    throw new Error("Invalid order cancellation");
  }
}
