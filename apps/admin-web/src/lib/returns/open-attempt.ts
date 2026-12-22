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

/** The reason without any "nothing was changed", then the warning. Applying it twice changes nothing. */
export function unconfirmedMessage(
  operation: ReturnOperation,
  message: string,
  copy: Dictionary["returnGuard"],
): string {
  const warning = operation === "create" ? copy.createUnconfirmed : copy.attemptUnconfirmed;
  if (message.endsWith(warning)) return message;
  const reasons: Readonly<Record<string, string>> = copy.reasons;
  const claiming = [...Object.entries(copy), ...Object.entries(copy.codes)].find(
    ([key, sentence]) => sentence === message && Object.hasOwn(reasons, key),
  );
  return `${claiming === undefined ? message : reasons[claiming[0]]} ${warning}`;
}
