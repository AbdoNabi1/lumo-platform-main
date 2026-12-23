import type { ReturnActionResult, ReturnActionState } from "@/lib/returns/action-state";
import type { PendingAccept, ReturnOperation } from "@/lib/returns/pending-operation";
import type { Dictionary } from "@/messages/en";

/** Wave 3b-1b-3 — what an operation's owner is given and what it says. Types only. */

/** Both from the server's session; either one missing turns every operation off. */
export interface ReturnIdentity {
  readonly tenantId: string | null;
  readonly principalId: string | null;
}

export interface ReturnIntent {
  /** Everything posted besides the UI version, the order, the return and the key. */
  readonly fields: readonly (readonly [string, string])[];
  readonly fingerprint: () => Promise<string | null>;
  /** An accept's version and choices, stored with its key so that exactly them can be sent again. */
  readonly accept?: PendingAccept;
}

export type ReturnAction = (
  previous: ReturnActionState,
  formData: FormData,
) => Promise<ReturnActionState>;

export interface OperationNotice {
  readonly tone: "success" | "error";
  readonly text: string;
  readonly state: ReturnActionState;
}

export interface ReturnOperationOptions {
  readonly operation: ReturnOperation;
  readonly identity: ReturnIdentity;
  readonly orderId: string;
  readonly returnId: string | null;
  readonly lineRef?: string | null;
  readonly action: ReturnAction;
  readonly t: Dictionary;
  readonly successText: (result: ReturnActionResult | undefined, intent: ReturnIntent) => string;
  readonly onSuccess?: () => void;
  /** The return version on screen, for an operation on a return; `null` for a create. */
  readonly version: number | null;
  /**
   * The role may, and a successful current read still has what this acts on. It gates every start and resend; checking
   * and discarding stay open without it.
   */
  readonly allowed: boolean;
  /**
   * For a submit that is not an exact reuse: does the latest read still offer everything it asks for? Asked before the
   * slot is taken and again before the post.
   */
  readonly stillOffered?: (intent: ReturnIntent) => boolean;
  /**
   * May this viewer send THIS intent now? Unlike `stillOffered` it also gates an exact reuse (a refund needs the
   * refund permission every time).
   */
  readonly permits?: (intent: ReturnIntent) => boolean;
  /**
   * A one-way operation: after a final answer (success, a final conflict, a stored decision that was read) this owner
   * starts nothing more, whatever the list on screen or the slot says. Only another scope lifts it.
   */
  readonly once?: boolean;
  /** What to say for THIS intent when its answer never arrived; `null` for the ordinary "not confirmed". */
  readonly lostText?: (intent: ReturnIntent) => string | null;
}
