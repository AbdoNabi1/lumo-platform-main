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
 * A 409 of the refund route. `REFUND_REFUSED` is about this very attempt, which can never pay any more; the other two
 * are about this call only.
 */
export function refundConflict(code: string | undefined, t: Dictionary): RefundError {
  const k = t.refundState;
  const refused = (message: string, pending: RefundError["pending"]): RefundError => ({
    ...refundUnknown(message),
    kind: "refused",
    pending,
  });
  switch (code) {
    case "REFUND_REFUSED":
      return refused(k.refused, "clear");
    case "REFUND_UNCONFIRMED":
      return refused(k.anotherUnconfirmed, "clear_if_new");
    case "NOT_REFUNDABLE":
      return refused(k.notRefundable, "clear_if_new");
    default:
      return refundUnknown(k.lost);
  }
}
