import type { Dictionary } from "@/messages/en";
import type { ReturnActionState } from "./action-state";
import type { PendingSettled, ReturnOperation } from "./pending-operation";

/**
 * Wave 3b-1b-3 (G3) — what staff are told while a submit with the same key may still have changed something. The action
 * applies it when the form says the key was used before; a screen applies it after `settlePending`, for a second submit
 * the action could not know about. Client-safe.
 */

/** An answer that left the slot's record in place: the attempt is still open. A success never is. */
export function leftAttemptOpen(settled: PendingSettled, state: ReturnActionState): boolean {
  return state.status === "error" && settled.status !== "cleared";
}

type ErrorState = Extract<ReturnActionState, { readonly status: "error" }>;

/** An accept that can never commit: the return already has its one decision, or can take none any more. */
export function isFinalAcceptConflict(state: ReturnActionState): boolean {
  return (
    state.status === "error" &&
    state.pending === "clear" &&
    state.code === "RETURN_DECISION_CONFLICT"
  );
}

/** The reason without any "nothing was changed". */
function reasonOnly(message: string, copy: Dictionary["returnGuard"]): string {
  const reasons: Readonly<Record<string, string>> = copy.reasons;
  const claiming = [...Object.entries(copy), ...Object.entries(copy.codes)].find(
    ([key, sentence]) => sentence === message && Object.hasOwn(reasons, key),
  );
  return claiming === undefined ? message : (reasons[claiming[0]] ?? message);
}

/** The reason without any "nothing was changed", then the warning. Applying it twice changes nothing. */
export function unconfirmedMessage(
  operation: ReturnOperation,
  message: string,
  copy: Dictionary["returnGuard"],
): string {
  const warning = operation === "create" ? copy.createUnconfirmed : copy.attemptUnconfirmed;
  if (message.endsWith(warning)) return message;
  return `${reasonOnly(message, copy)} ${warning}`;
}

/**
 * What a screen says after `settlePending`:
 * - settled, a final accept conflict or a check-Payments answer: the message as it is;
 * - another start of the same key is known: the reason and the earlier-attempt warning;
 * - a sole start whose answer leaves the outcome open (lost reply, no code, wrong status, unusable storage): the reason
 *   and "check first", with no earlier attempt named;
 * - a sole plain 401/403/404/CONCURRENCY, or anything else: the reason alone.
 */
export function answerMessage(
  operation: ReturnOperation,
  state: ErrorState,
  settled: PendingSettled,
  copy: Dictionary["returnGuard"],
): string {
  const { message } = state;
  if (state.kind === "check_payments" || isFinalAcceptConflict(state)) return message;
  if (!leftAttemptOpen(settled, state)) return message;
  if (settled.shared) return unconfirmedMessage(operation, message, copy);
  const ambiguous =
    settled.status === "unavailable" ||
    state.kind === "unknown" ||
    (state.sent && state.pending === "keep" && state.plain !== true);
  // the lost-reply sentence already says to check first
  if (!ambiguous || message === copy.unknownResult) return message;
  const check = operation === "create" ? copy.checkListFirst : copy.checkFirst;
  return message.endsWith(check) ? message : `${reasonOnly(message, copy)} ${check}`;
}
