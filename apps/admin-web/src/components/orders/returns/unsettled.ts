import {
  observedRecord,
  type ObservedRecord,
  type PendingRead,
  type PendingRecord,
} from "@/lib/returns/pending-operation";

/** Wave 3b-1b-3 — a pending slot as a person is shown it. Client-safe. */
export interface Unsettled {
  /** The record a reuse may take up, or that the slot cannot be read as one. The slot's text is never kept here. */
  readonly observed: ObservedRecord | { readonly kind: "invalid" };
  /** The last start was refused with a plain denial: nothing else is claimed about it. */
  readonly denied: boolean;
  /** The return version the attempt was made on, when the record says. */
  readonly version: number | null;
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
    const { denied, expectedVersion } = read.record;
    return {
      observed: observedRecord(read.record),
      denied: denied === true,
      version: expectedVersion ?? null,
    };
  }
  return read.status === "invalid"
    ? { observed: { kind: "invalid" }, denied: false, version: null }
    : null;
}

export const holdsKey = (slot: Unsettled, key: string) =>
  slot.observed.kind === "record" && slot.observed.key === key;

/** `version` is the one on screen; `null` for a create, which has none to drift from. */
export function driftOf(unsettled: Unsettled | null, version: number | null): Drift {
  if (unsettled === null || unsettled.observed.kind === "invalid") return null;
  if (version === null || unsettled.version === version) return null;
  return unsettled.version === null ? "unverified" : "changed";
}
