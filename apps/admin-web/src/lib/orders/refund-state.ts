import type { ReturnActionState } from "@/lib/returns/action-state";
import type { Dictionary } from "@/messages/en";

/**
 * Wave 3b-2a — what refunding an order answered, for the button that asked. The same state as a returns write, so the
 * same rules decide whether the attempt is over (`settlePending`). Client-safe.
 */
export type RefundActionState = ReturnActionState;
type RefundError = Extract<RefundActionState, { readonly status: "error" }>;

/** The refund may or may not have been paid: the attempt is kept, so that pressing again repeats it. */
export function refundUnknown(message: string): RefundError {
  return {
    status: "error",
    message,
    fieldErrors: {},
    kind: "unknown",
    sent: true,
    pending: "keep",
  };
}

/**
 * A 409 of either refund route. `REFUND_REFUSED` is about this very attempt, which can never pay any more, and a
 * mismatch about its id, which other content can never use; the others are about this call only. The last ones name the
 * field they are about (wave 3b-2b).
 */
export function refundConflict(code: string | undefined, t: Dictionary): RefundError {
  const k = t.refundState;
  const refused = (message: string, pending: RefundError["pending"]): RefundError => ({
    ...refundUnknown(message),
    kind: "refused",
    pending,
  });
  const about = (field: string, message: string): RefundError => ({
    ...refused(message, "clear_if_new"),
    fieldErrors: { [field]: message },
  });
  switch (code) {
    case "REFUND_REFUSED":
      return refused(k.refused, "clear");
    case "REFUND_UNCONFIRMED":
      return refused(k.anotherUnconfirmed, "clear_if_new");
    case "NOT_REFUNDABLE":
      return refused(k.notRefundable, "clear_if_new");
    case "REFUND_ATTEMPT_MISMATCH":
      return refused(t.refundPage.attemptMismatch, "clear");
    case "REFUND_QUANTITIES_CHANGED":
      return about("lines", t.refundPage.quantitiesChanged);
    case "REFUND_RESTOCK_UNAVAILABLE":
      return about("lines", t.refundPage.restockUnavailable);
    case "REFUND_AMOUNT_TOO_HIGH":
      return about("amountMinor", t.refundPage.amountTooHigh);
    case "REFUND_SHIPPING_TOO_HIGH":
      return about("shippingMinor", t.refundPage.shippingTooHigh);
    default:
      return refundUnknown(k.lost);
  }
}
