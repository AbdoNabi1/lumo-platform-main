import { acceptFingerprint, type PendingAccept } from "@/lib/returns/pending-operation";
import type { ReturnIntent } from "./operation-types";

/**
 * Wave 3b-1b-3 (A6-1) — an accept as it is posted: the version it was decided on and one choice per line. A first send
 * is built from what was confirmed; a resend ONLY from the stored record, with `reconcile` = that record's fingerprint,
 * which is what lets it go out behind a return that has moved on. Client-safe.
 */
export function acceptIntent(
  returnId: string,
  accept: PendingAccept,
  reconcile?: string,
): ReturnIntent {
  return {
    fields: [
      ["expectedVersion", String(accept.expectedVersion)],
      ...accept.lines.flatMap((line) => [
        ["lineRef", line.ref] as const,
        [`disposition_${line.ref}`, line.disposition] as const,
        ...(line.itemId === null ? [] : [[`itemId_${line.ref}`, line.itemId] as const]),
      ]),
      ...(reconcile === undefined ? [] : [["reconcileFingerprint", reconcile] as const]),
    ],
    fingerprint: () => acceptFingerprint(returnId, accept.expectedVersion, accept.lines),
    accept,
  };
}
