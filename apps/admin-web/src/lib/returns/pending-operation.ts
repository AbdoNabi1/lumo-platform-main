import type { ReturnActionState } from "./action-state";
import { canonicalRef, count, filled, isRecord, listOf, nullable, oneOf, shape } from "./check";
import { RETURN_DISPOSITIONS, type ReturnDispositionValue } from "./list-dto";
import type { SubmittedCreateLine } from "./write-proof";

/**
 * Wave 3b-1b-3 (R2.5, A6-1) — the operation a tab has submitted and not yet seen settled, so that a reload retries it
 * with the SAME key and, for an accept, the SAME version and choices. Partitioned by tenant, principal, order, return,
 * operation and line. It holds a key and a fingerprint (plus an accept's canonical choices): never notes, never
 * credentials. A storage that cannot be used is REPORTED; a new key is never minted in its place. Client-safe.
 */

export type ReturnOperation =
  | "create"
  | "decision"
  | "rma"
  | "mark-received"
  | "inspection"
  | "reject-items"
  | "accept-decision"
  | "close"
  | "resolution";

export interface PendingScope {
  readonly tenantId: string;
  readonly principalId: string;
  readonly orderId: string;
  /** `null` for a create: there is no return yet. */
  readonly returnId: string | null;
  readonly operation: ReturnOperation;
  /** The line of a per-line operation (inspection), else `null`. */
  readonly lineRef: string | null;
}

export interface PendingAcceptLine {
  readonly ref: string;
  readonly disposition: ReturnDispositionValue;
  readonly itemId: string | null;
}

export interface PendingAccept {
  readonly expectedVersion: number;
  readonly lines: readonly PendingAcceptLine[];
}

export interface PendingRecord {
  readonly v: 1;
  readonly scope: PendingScope;
  readonly key: string;
  readonly fingerprint: string;
  readonly accept?: PendingAccept;
}

export type PendingStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** The tab's own storage, or `null` where the browser refuses it. */
export function tabStorage(): PendingStorage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** sha256 hex of the JSON of `value`; `null` where the browser cannot digest (never a weaker stand-in). */
export async function intentFingerprint(value: unknown): Promise<string | null> {
  try {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  } catch {
    return null;
  }
}

function canonicalLines(lines: readonly PendingAcceptLine[]): PendingAcceptLine[] {
  return lines
    .map((line) => ({
      ref: canonicalRef(line.ref),
      disposition: line.disposition,
      itemId: line.itemId === null ? null : canonicalRef(line.itemId),
    }))
    .sort((a, b) => (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0));
}

export function acceptFingerprint(
  returnId: string,
  expectedVersion: number,
  lines: readonly PendingAcceptLine[],
): Promise<string | null> {
  return intentFingerprint([
    "accept",
    canonicalRef(returnId),
    expectedVersion,
    canonicalLines(lines),
  ]);
}

export function createFingerprint(
  orderId: string,
  lines: readonly SubmittedCreateLine[],
): Promise<string | null> {
  const canonical = lines
    .map((line) => [
      canonicalRef(line.orderItemRef),
      line.quantity,
      line.reasonCode,
      line.reasonNote ?? null,
    ])
    .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1));
  return intentFingerprint(["create", canonicalRef(orderId), canonical]);
}

export function storageKey(scope: PendingScope): string {
  return `morbeh.returns.pending.v1:${JSON.stringify([
    scope.tenantId,
    scope.principalId,
    canonicalRef(scope.orderId),
    scope.returnId === null ? null : canonicalRef(scope.returnId),
    scope.operation,
    scope.lineRef === null ? null : canonicalRef(scope.lineRef),
  ])}`;
}

const acceptShape = shape({
  expectedVersion: count,
  lines: listOf(
    shape({
      ref: filled,
      disposition: oneOf(...RETURN_DISPOSITIONS),
      itemId: nullable(filled),
    }),
  ),
});

export type PendingRead =
  | { readonly status: "none" }
  | { readonly status: "unavailable" }
  /** Unreadable, edited or another scope's record: the earlier operation must be reconciled by a person. */
  | { readonly status: "invalid" }
  | { readonly status: "found"; readonly record: PendingRecord };

export async function readPending(
  storage: PendingStorage | null,
  scope: PendingScope,
): Promise<PendingRead> {
  if (storage === null) return { status: "unavailable" };
  let raw: string | null;
  try {
    raw = storage.getItem(storageKey(scope));
  } catch {
    return { status: "unavailable" };
  }
  if (raw === null) return { status: "none" };
  let record: unknown;
  try {
    record = JSON.parse(raw);
  } catch {
    return { status: "invalid" };
  }
  if (
    !isRecord(record) ||
    record["v"] !== 1 ||
    !filled(record["key"]) ||
    !filled(record["fingerprint"]) ||
    !isRecord(record["scope"]) ||
    storageKey(record["scope"] as unknown as PendingScope) !== storageKey(scope)
  )
    return { status: "invalid" };
  if (scope.operation === "accept-decision") {
    const accept = record["accept"];
    if (!acceptShape(accept) || scope.returnId === null) return { status: "invalid" };
    const { expectedVersion, lines } = accept as PendingAccept;
    if ((await acceptFingerprint(scope.returnId, expectedVersion, lines)) !== record["fingerprint"])
      return { status: "invalid" };
  }
  return { status: "found", record: record as unknown as PendingRecord };
}

export type PendingBegin =
  | { readonly status: "ready"; readonly key: string; readonly reused: boolean }
  | { readonly status: "unavailable" }
  | { readonly status: "invalid" }
  /** A create or accept is still unsettled with another intent: discard it explicitly before a new one. */
  | { readonly status: "mismatch"; readonly record: PendingRecord };

/**
 * The key to post for this intent, stored BEFORE the submit. The same intent keeps its key. Another intent rotates it,
 * except for a create or an accept, which only an explicit {@link clearPending} replaces.
 */
export async function beginPending(
  storage: PendingStorage | null,
  scope: PendingScope,
  fingerprint: string | null,
  accept?: PendingAccept,
  mint: () => string = () => globalThis.crypto.randomUUID(),
): Promise<PendingBegin> {
  if (fingerprint === null) return { status: "unavailable" };
  const current = await readPending(storage, scope);
  if (current.status === "unavailable" || current.status === "invalid") return current;
  if (current.status === "found") {
    if (current.record.fingerprint === fingerprint)
      return { status: "ready", key: current.record.key, reused: true };
    if (scope.operation === "create" || scope.operation === "accept-decision")
      return { status: "mismatch", record: current.record };
  }
  const record: PendingRecord = {
    v: 1,
    scope,
    key: mint(),
    fingerprint,
    ...(accept === undefined
      ? {}
      : {
          accept: {
            expectedVersion: accept.expectedVersion,
            lines: canonicalLines(accept.lines),
          },
        }),
  };
  try {
    storage!.setItem(storageKey(scope), JSON.stringify(record));
  } catch {
    return { status: "unavailable" };
  }
  return { status: "ready", key: record.key, reused: false };
}

export function clearPending(
  storage: PendingStorage | null,
  scope: PendingScope,
): { readonly status: "cleared" | "unavailable" } {
  if (storage === null) return { status: "unavailable" };
  try {
    storage.removeItem(storageKey(scope));
  } catch {
    return { status: "unavailable" };
  }
  return { status: "cleared" };
}

/**
 * Whether the answer settles the record. `reused` = the record existed before this submit: an unsent retry says nothing
 * about the earlier attempt, while a record this very submit wrote and never sent has nothing to protect.
 */
export function shouldClearPending(state: ReturnActionState, reused: boolean): boolean {
  if (state.status === "idle") return false;
  if (state.status === "success") return true;
  return state.pending === "clear" || (!state.sent && !reused);
}
