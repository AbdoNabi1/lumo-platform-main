import type { ReturnAttempt } from "./return-attempt";
import type { StoredJsonObject } from "./return-request";
import type { ReturnApproval } from "./value-objects/return-approval";

/** What the conflict rules read of a return; a {@link ReturnRequest} satisfies it structurally. */
export interface RejectionSource {
  readonly approval: ReturnApproval | undefined;
  readonly attempts: readonly ReturnAttempt[];
}
export interface AcceptConflictSource extends RejectionSource {
  readonly storedDecision: StoredJsonObject;
}

/**
 * Affirmative rejection evidence (T2a's rule, shared): a rejected approval, or ANY failed accept attempt (T2b records
 * it even for a rejection without actor or key). An opaque stored `reject` key is deliberately NOT part of this: on its
 * own it never releases capacity.
 */
export function hasAffirmativeRejection(source: RejectionSource): boolean {
  return (
    source.approval?.approved === false ||
    source.attempts.some((a) => a.kind === "accept" && a.outcome === "failed")
  );
}

/**
 * Whether a return carries evidence that contradicts accepting it: affirmative rejection evidence OR a stored `reject`
 * key (present in any form, even an unreadable one; history is never reinterpreted or erased). One predicate for both
 * sides of the same fact:
 *
 * - hydration of a stored accept proof (the actual approval and the tenant-scoped attempts of the row): a conflict makes
 *   the row corrupt (strict) / unreadable (tolerant), so it is never replayed as a success;
 * - a fresh decision: a target that already carries such evidence is refused before any stock call, save or outbox.
 *
 * Rows without accept proof are not judged by this on hydration (legacy rows stay readable).
 */
export function hasAcceptConflict(source: AcceptConflictSource): boolean {
  return (
    Object.prototype.hasOwnProperty.call(source.storedDecision, "reject") ||
    hasAffirmativeRejection(source)
  );
}
