import { canonicalRef } from "@/lib/returns/check";
import type { ReturnV2Dto } from "@/lib/returns/list-dto";
import { intentFingerprint, type ReturnOperation } from "@/lib/returns/pending-operation";
import type { Dictionary } from "@/messages/en";
import type { ReturnIdentity, ReturnIntent, ReturnOperationHandle } from "./use-return-operation";

/** Wave 3b-1b-3 — what every operation form on one return is given, and how its intent is posted. */
export interface ReturnFormProps {
  readonly orderId: string;
  readonly returnRequest: ReturnV2Dto;
  readonly identity: ReturnIdentity;
  /** This viewer's role may do it; the API's 403 stays final. */
  readonly permitted: boolean;
  /** The list on screen is the latest read; a stale one starts nothing. */
  readonly fresh: boolean;
  readonly headingId: string;
  readonly panelHost: HTMLElement | null;
  readonly t: Dictionary;
}

/** The posted intent of an operation on a return: the version the page showed and the fields, fingerprinted whole. */
export function returnIntent(
  operation: ReturnOperation,
  returnRequest: ReturnV2Dto,
  fields: readonly (readonly [string, string])[],
): ReturnIntent {
  const posted: readonly (readonly [string, string])[] = [
    ["expectedVersion", String(returnRequest.version)],
    ...fields,
  ];
  return {
    fields: posted,
    fingerprint: () => intentFingerprint([operation, canonicalRef(returnRequest.id), posted]),
  };
}

/** The note as the action sends it: trimmed, left out when empty. */
export function noteField(note: string): readonly (readonly [string, string])[] {
  const trimmed = note.trim();
  return trimmed === "" ? [] : [["note", trimmed]];
}

/**
 * The form is shown while it may start something, and kept (with its draft) while a request is out, a refusal is on
 * screen or an unsettled attempt can be sent again by pressing it.
 */
export function formShown(
  permitted: boolean,
  eligible: boolean,
  handle: ReturnOperationHandle,
): boolean {
  return (
    permitted && (eligible || handle.busy || handle.notice?.tone === "error" || handle.recovering)
  );
}

/** A press does something: a new attempt where one may start, else the unsettled one again. */
export function canPress(eligible: boolean, handle: ReturnOperationHandle): boolean {
  return handle.ready && (eligible || handle.recovering);
}
