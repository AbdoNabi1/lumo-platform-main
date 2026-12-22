import type { ReturnActionState } from "./action-state";
import {
  canonicalRef,
  count,
  filled,
  isIdempotencyKey,
  isRecord,
  listOf,
  nullable,
  oneOf,
  positive,
  shape,
  text,
} from "./check";
import { RETURN_DISPOSITIONS, type ReturnDispositionValue } from "./list-dto";
import type { SubmittedCreateLine } from "./write-proof";

/**
 * Wave 3b-1b-3 (R2.5, A6-1) — the operation a tab has submitted and not yet seen settled, so that a reload retries it
 * with the SAME key and, for an accept, the SAME version and choices. Partitioned by tenant, principal, order, return,
 * operation and line. It holds a key and a fingerprint (plus an accept's canonical choices): never notes, never
 * credentials. A storage that cannot be used is REPORTED; a new key is never minted in its place. One slot holds one key:
 * a start writes only over the slot it read. A record leaves it on positive final proof, on the answer to a sole fresh
 * start, or when a person discards what they were shown: a refusal says nothing about a call that has not finished.
 * Client-safe.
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
  /** How many submits have taken this record up; an unsent one may only drop it while it is still the last. */
  readonly starts: number;
  readonly accept?: PendingAccept;
}

/** Posted beside the key: `"true"` when the record existed before this submit. It only chooses the wording. */
export const PENDING_REUSED_FIELD = "pendingReused";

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

/** Checked before a stored scope is canonicalized: it is whatever the storage holds. */
const scopeShape = shape({
  tenantId: text,
  principalId: text,
  orderId: text,
  returnId: nullable(text),
  operation: text,
  lineRef: nullable(text),
});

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

/** `observed` is the slot's text as read: what a person who reconciles it hands back to {@link discardPending}. */
export interface InvalidSlot {
  readonly status: "invalid";
  readonly observed: string;
}

export type PendingRead =
  | { readonly status: "none" }
  | { readonly status: "unavailable" }
  /** Unreadable, edited or another scope's record: the earlier operation must be reconciled by a person. */
  | InvalidSlot
  | { readonly status: "found"; readonly record: PendingRecord };

/** The slot's text, `null` when empty, `undefined` when the storage cannot be read. */
function readSlot(storage: PendingStorage, scope: PendingScope): string | null | undefined {
  try {
    return storage.getItem(storageKey(scope));
  } catch {
    return undefined;
  }
}

export async function readPending(
  storage: PendingStorage | null,
  scope: PendingScope,
): Promise<PendingRead> {
  if (storage === null) return { status: "unavailable" };
  const raw = readSlot(storage, scope);
  return raw === undefined ? { status: "unavailable" } : parseSlot(raw, scope);
}

async function parseSlot(raw: string | null, scope: PendingScope): Promise<PendingRead> {
  if (raw === null) return { status: "none" };
  const invalid: InvalidSlot = { status: "invalid", observed: raw };
  let record: unknown;
  try {
    record = JSON.parse(raw);
  } catch {
    return invalid;
  }
  if (
    !isRecord(record) ||
    record["v"] !== 1 ||
    !isIdempotencyKey(record["key"]) ||
    !filled(record["fingerprint"]) ||
    !positive(record["starts"]) ||
    !scopeShape(record["scope"]) ||
    storageKey(record["scope"] as PendingScope) !== storageKey(scope)
  )
    return invalid;
  if (scope.operation === "accept-decision") {
    const accept = record["accept"];
    if (!acceptShape(accept) || scope.returnId === null) return invalid;
    const { expectedVersion, lines } = accept as PendingAccept;
    if ((await acceptFingerprint(scope.returnId, expectedVersion, lines)) !== record["fingerprint"])
      return invalid;
  }
  return { status: "found", record: record as unknown as PendingRecord };
}

/** One submit's hold on a slot: what it posts, and what it may later settle. */
export interface PendingAttempt {
  readonly key: string;
  /** The record existed before this submit. */
  readonly reused: boolean;
  /** This submit's place among the record's starts. */
  readonly start: number;
}

export type PendingBegin =
  | ({ readonly status: "ready" } & PendingAttempt)
  | { readonly status: "unavailable" }
  | InvalidSlot
  /** A create or accept is still unsettled with another intent: discard it explicitly before a new one. */
  | { readonly status: "mismatch"; readonly record: PendingRecord };

/** A slot that keeps changing under this many reads is left alone. */
const SLOT_ATTEMPTS = 8;

/**
 * The key to post for this intent, stored BEFORE the submit. The same intent keeps its key, however many starts overlap.
 * Another intent rotates it, except for a create or an accept, which only an explicit {@link discardPending} replaces.
 */
export async function beginPending(
  storage: PendingStorage | null,
  scope: PendingScope,
  fingerprint: string | null,
  accept?: PendingAccept,
  mint: () => string = () => globalThis.crypto.randomUUID(),
): Promise<PendingBegin> {
  if (fingerprint === null || storage === null) return { status: "unavailable" };
  for (let turn = 0; turn < SLOT_ATTEMPTS; turn += 1) {
    const raw = readSlot(storage, scope);
    if (raw === undefined) return { status: "unavailable" };
    const current = await parseSlot(raw, scope);
    // no `await` from this comparison to the write: they are one step
    if (readSlot(storage, scope) !== raw) continue;
    return takeSlot(storage, scope, current, fingerprint, accept, mint);
  }
  return { status: "unavailable" };
}

function takeSlot(
  storage: PendingStorage,
  scope: PendingScope,
  current: PendingRead,
  fingerprint: string,
  accept: PendingAccept | undefined,
  mint: () => string,
): PendingBegin {
  if (current.status === "unavailable" || current.status === "invalid") return current;
  const found = current.status === "found" ? current.record : null;
  const same = found !== null && found.fingerprint === fingerprint;
  if (found !== null && !same) {
    if (scope.operation === "create" || scope.operation === "accept-decision")
      return { status: "mismatch", record: found };
  }
  const key = same ? found.key : mint();
  if (!isIdempotencyKey(key)) return { status: "unavailable" };
  const record: PendingRecord = same
    ? { ...found, starts: found.starts + 1 }
    : {
        v: 1,
        scope,
        key,
        fingerprint,
        starts: 1,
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
    storage.setItem(storageKey(scope), JSON.stringify(record));
  } catch {
    return { status: "unavailable" };
  }
  return { status: "ready", key: record.key, reused: same, start: record.starts };
}

/** What an answer says about the calls that carry its key: a final fact, only "not this one", or nothing. */
function proofOf(state: ReturnActionState): "final" | "negative" | "none" {
  if (state.status === "idle") return "none";
  if (state.status === "success" || state.pending === "clear") return "final";
  return !state.sent || state.pending === "clear_if_new" ? "negative" : "none";
}

export interface PendingRemoval {
  readonly status: "cleared" | "kept" | "unavailable";
}

export interface PendingSettled extends PendingRemoval {
  /**
   * Another start of the SAME key is known: this submit reused the record, was not its first start, or the record counts
   * more than one. An absent, replaced or unreadable slot is not proof of another start. It only chooses the wording.
   */
  readonly shared: boolean;
}

/** Removes the slot's record when `matches` accepts it, in the same step as the read. */
function removeIf(
  storage: PendingStorage | null,
  scope: PendingScope,
  matches: (record: Readonly<Record<string, unknown>> | null, raw: string) => boolean,
): PendingRemoval {
  if (storage === null) return { status: "unavailable" };
  const raw = readSlot(storage, scope);
  if (raw === undefined) return { status: "unavailable" };
  if (raw === null) return { status: "kept" };
  let record: unknown = null;
  try {
    record = JSON.parse(raw);
  } catch {
    // unreadable: only a person who saw this text may remove it
  }
  if (!matches(isRecord(record) ? record : null, raw)) return { status: "kept" };
  try {
    storage.removeItem(storageKey(scope));
  } catch {
    return { status: "unavailable" };
  }
  return { status: "cleared" };
}

/**
 * What an answer does to the slot, for the submit that started it, and only while the slot still holds that submit's
 * key. Positive final proof (a proven success, or a stored decision) drops the record. A refusal, or nothing sent, drops
 * it only for a sole fresh start: another call with the same key may still commit after this one was refused.
 * Everything else keeps it.
 */
export function settlePending(
  storage: PendingStorage | null,
  scope: PendingScope,
  attempt: PendingAttempt,
  state: ReturnActionState,
): PendingSettled {
  const proof = proofOf(state);
  let shared = attempt.reused || attempt.start > 1;
  const removal = removeIf(storage, scope, (record) => {
    if (record === null || record["key"] !== attempt.key) return false;
    const starts = record["starts"];
    if (positive(starts) && (starts as number) > 1) shared = true;
    if (proof === "none") return false;
    return proof === "final" || (!attempt.reused && attempt.start === 1 && starts === 1);
  });
  // an answer that proves nothing removes nothing, whatever the storage did
  return { status: proof === "none" ? "kept" : removal.status, shared };
}

/**
 * The explicit discard: a person has reconciled the earlier operation and gives its key up. `observed` is the key of the
 * record they were shown (or, for an unreadable one, its text): a slot that has changed since is left alone.
 */
export function discardPending(
  storage: PendingStorage | null,
  scope: PendingScope,
  observed: string,
): PendingRemoval {
  return removeIf(
    storage,
    scope,
    (record, raw) => raw === observed || record?.["key"] === observed,
  );
}
