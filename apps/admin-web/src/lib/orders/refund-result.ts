import type { MutationResult } from "@/lib/api/client";
import { toFormState } from "@/lib/api/mutation";
import type { Dictionary } from "@/messages/en";
import { isRefundUnconfirmed, type RefundAnswer } from "./refund-answer";
import { refundConflict, refundUnknown, type RefundActionState } from "./refund-state";

/**
 * What a refund route answered, for the form that asked. Only a proven "paid" is a success. `null`: the call itself
 * failed, so the refund may have been made. Server-only.
 */
export function refundResultState(
  result: MutationResult<RefundAnswer> | null,
  t: Dictionary,
): RefundActionState {
  if (result === null) return refundUnknown(t.refundState.lost);
  switch (result.outcome) {
    case "ok":
      return isRefundUnconfirmed(result.data)
        ? refundUnknown(t.refundState.justSent)
        : { status: "success" };
    case "conflict":
      return refundConflict(result.code, t);
    case "error":
      return refundUnknown(
        result.code === "REFUND_NOT_RECORDED" ? t.refundState.notRecorded : t.refundState.lost,
      );
    default: {
      const said = toFormState(result, t.formErrors);
      const message = said.status === "error" ? said.message : t.refundState.lost;
      return { ...refundUnknown(message), kind: "refused" };
    }
  }
}
