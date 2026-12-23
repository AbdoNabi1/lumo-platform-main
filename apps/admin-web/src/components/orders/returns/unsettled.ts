import {
  observedRecord,
  type ObservedRecord,
  type PendingAccept,
  type PendingRead,
  type PendingRecord,
} from "@/lib/returns/pending-operation";

/** Wave 3b-1b-3 — a pending slot as a person is shown it. Client-safe. */
export interface Unsettled {
  /** The record a reuse may take up, or that the slot cannot be read as one. The slot's text is never kept here. */
  readonly observed: ObservedRecord | { readonly kind: "invalid" };
  /**
   * The last start was refused with a plain denial: nothing else is claimed about it. `unchecked`: the slot could not be
   * read or marked then, so it is not known whether that was the only start.
   */
  readonly denial: "denied" | "unchecked" | null;
  /** The return version the attempt was made on, when the record says. */
  readonly version: number | null;
  /** An accept's stored version and choices: what a resend is built from, verified against the fingerprint. */
  readonly accept: PendingAccept | null;
}

/**
 * A final answer whose key may still be in the slot: a proven success, or an error that settled the matter (a final
 * conflict, a stored decision). Nothing is started until a read shows the key gone.
 */
export interface CleanupHold {
  readonly key: string;
  readonly why: "success" | "decided";
}

/** Why an unsettled attempt on a return can no longer be sent from this screen. */
export type Drift = "changed" | "unverified" | null;

export function unsettledOf(
  read: PendingRead | { readonly status: "found"; readonly record: PendingRecord },
): Unsettled | null {
  if (read.status === "found") {
    const { accept, denied, expectedVersion, scope } = read.record;
    return {
      observed: observedRecord(read.record),
      denial: denied === true ? "denied" : null,
      version: expectedVersion ?? null,
      // only an accept's own record has been held against its fingerprint
      accept: scope.operation === "accept-decision" ? (accept ?? null) : null,
    };
  }
  return read.status === "invalid"
    ? { observed: { kind: "invalid" }, denial: null, version: null, accept: null }
    : null;
}

/** A denial that could not be recorded stays one for as long as the slot holds that same start. */
export function keepDenial(before: Unsettled | null, now: Unsettled | null): Unsettled | null {
  if (before?.denial !== "unchecked" || now === null || now.denial !== null) return now;
  const [was, is] = [before.observed, now.observed];
  const same =
    was.kind === "record" && is.kind === "record" && was.key === is.key && was.starts === is.starts;
  return same ? { ...now, denial: "unchecked" } : now;
}

export const holdsKey = (slot: Unsettled, key: string) =>
  slot.observed.kind === "record" && slot.observed.key === key;

/**
 * `version` is the one on screen; `null` for a create, which has none to drift from. A stored accept never drifts: it is
 * sent again with its own version, which is how its stored answer is learnt.
 */
export function driftOf(unsettled: Unsettled | null, version: number | null): Drift {
  if (unsettled === null || unsettled.observed.kind === "invalid" || unsettled.accept !== null)
    return null;
  if (version === null || unsettled.version === version) return null;
  return unsettled.version === null ? "unverified" : "changed";
}
