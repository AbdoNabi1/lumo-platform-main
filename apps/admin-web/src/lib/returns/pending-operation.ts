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
 * start, or when a person discards the exact text they were shown: a refusal says nothing about a call that has not finished.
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
  | "resolution"
  | "finish-refund"
  | "close-without-refund";

export interface PendingScope {
  readonly tenantId: string;
  readonly principalId: string;
  readonly orderId: string;
  /** `null` for a create: there is no return yet. */
  readonly returnId: string | null;
  /** Refunding or cancelling an order keeps its attempt the same way; there the key is the `attemptId`, not a request key. */
  readonly operation: ReturnOperation | "order-refund" | "order-cancel";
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
  /** The return version the attempt was made on; absent for a create, and an accept keeps its own. */
  readonly expectedVersion?: number;
  /** The last sole start was answered with a plain denial. Any new start removes it. */
  readonly denied?: true;
}

/** What a reuse-only start takes up again, compared after the slot has been validated. */
export type ObservedRecord = {
  readonly kind: "record";
  readonly key: string;
  readonly starts: number;
  readonly fingerprint: string;
};

export function observedRecord(record: PendingRecord): ObservedRecord {
  const { key, starts, fingerprint } = record;
  return { kind: "record", key, starts, fingerprint };
}

function isObserved(record: Readonly<Record<string, unknown>>, seen: ObservedRecord): boolean {
  return (
    record["key"] === seen.key &&
    record["starts"] === seen.starts &&
    record["fingerprint"] === seen.fingerprint
  );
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

/** `observed` is the slot's text as read: what a person who reconciles it hands back to {@link discardPending}. Never shown. */
export interface InvalidSlot {
  readonly status: "invalid";
  readonly observed: string;
}

export type PendingRead =
  | { readonly status: "none" }
  | { readonly status: "unavailable" }
  /** Unreadable, edited or another scope's record: the earlier operation must be reconciled by a person. */
  | InvalidSlot
  | { readonly status: "found"; readonly record: PendingRecord; readonly observed: string };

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
    (record["expectedVersion"] !== undefined && !count(record["expectedVersion"])) ||
    (record["denied"] !== undefined && record["denied"] !== true) ||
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
  return { status: "found", record: record as unknown as PendingRecord, observed: raw };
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
  /** A reuse-only start found the slot absent, unreadable, replaced or taken up again: nothing was written. */
  | { readonly status: "moved" }
  /** Another intent than the unsettled one: it is discarded explicitly before a new one. */
  | { readonly status: "mismatch"; readonly record: PendingRecord };

/** What the caller was shown in the slot, held to inside the take itself; without either, the take decides alone. */
type ShownSlot =
  /** Reuse-only: take up exactly this record again, or refuse. Nothing is rotated or minted. */
  | { readonly only: ObservedRecord; readonly empty?: never }
  /** Nothing was there: whatever is there now, readable or not, is left as it is. */
  | { readonly only?: never; readonly empty?: boolean };

export type PendingBeginOptions = ShownSlot & {
  /** Stored on a new record of an operation on a return. */
  readonly expectedVersion?: number;
  /** A record was taken up again: hands over the way back, for an answer that proves this start sent nothing. */
  readonly onReuse?: (undo: () => void) => void;
};

/** A slot that keeps changing under this many reads is left alone. */
const SLOT_ATTEMPTS = 8;

/**
 * The key to post for this intent, stored BEFORE the submit. The same intent keeps its key, however many starts overlap.
 * Another intent rotates it, except for a create or an accept, which only an explicit {@link discardPending} replaces.
 * With `only`, the record that was shown is reused or the start is refused; with `empty`, anything in the slot refuses
 * it. Either check is part of the take itself.
 */
export async function beginPending(
  storage: PendingStorage | null,
  scope: PendingScope,
  fingerprint: string | null,
  accept?: PendingAccept,
  mint: () => string = () => globalThis.crypto.randomUUID(),
  options: PendingBeginOptions = {},
): Promise<PendingBegin> {
  if (fingerprint === null || storage === null) return { status: "unavailable" };
  for (let turn = 0; turn < SLOT_ATTEMPTS; turn += 1) {
    const raw = readSlot(storage, scope);
    if (raw === undefined) return { status: "unavailable" };
    const current = await parseSlot(raw, scope);
    // no `await` from this comparison to the write: they are one step
    if (readSlot(storage, scope) !== raw) continue;
    return takeSlot(storage, scope, current, fingerprint, accept, mint, options);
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
  { only, empty, expectedVersion, onReuse }: PendingBeginOptions,
): PendingBegin {
  if (current.status === "unavailable") return current;
  if (empty && current.status !== "none") return { status: "moved" };
  if (only !== undefined) {
    if (current.status !== "found" || !isObserved({ ...current.record }, only))
      return { status: "moved" };
    if (current.record.fingerprint !== fingerprint)
      return { status: "mismatch", record: current.record };
  }
  if (current.status === "invalid") return current;
  const found = current.status === "found" ? current.record : null;
  const same = found !== null && found.fingerprint === fingerprint;
  if (found !== null && !same) {
    if (scope.operation === "create" || scope.operation === "accept-decision")
      return { status: "mismatch", record: found };
  }
  const key = same ? found.key : mint();
  if (!isIdempotencyKey(key)) return { status: "unavailable" };
  let record: PendingRecord;
  if (same) {
    const { denied: _denied, ...kept } = found;
    record = { ...kept, starts: found.starts + 1 };
  } else {
    record = {
      v: 1,
      scope,
      key,
      fingerprint,
      starts: 1,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      ...(accept === undefined
        ? {}
        : {
            accept: {
              expectedVersion: accept.expectedVersion,
              lines: canonicalLines(accept.lines),
            },
          }),
    };
  }
  const written = JSON.stringify(record);
  try {
    storage.setItem(storageKey(scope), written);
  } catch {
    return { status: "unavailable" };
  }
  if (same && current.status === "found") {
    onReuse?.(() => putBack(storage, scope, written, current.observed));
  }
  return { status: "ready", key: record.key, reused: same, start: record.starts };
}

/** The record's earlier text, only while the slot still holds exactly what that start wrote. */
function putBack(
  storage: PendingStorage,
  scope: PendingScope,
  written: string,
  before: string,
): void {
  if (readSlot(storage, scope) !== written) return;
  try {
    storage.setItem(storageKey(scope), before);
  } catch {
    // the record stays, counted once more: it still holds the same key
  }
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

/** `gone`: there was nothing left to discard — somebody else settled it. */
export interface PendingDiscard {
  readonly status: PendingRemoval["status"] | "gone";
}

export interface PendingSettled extends PendingRemoval {
  /**
   * Another start of the SAME key is known: this submit reused the record, was not its first start, or the record counts
   * more than one. An absent, replaced or unreadable slot is not proof of another start. It only chooses the wording.
   */
  readonly shared: boolean;
  /** This answer's plain denial was written on the record. Absent when it was not, or could not be. */
  readonly marked?: true;
}

/** Removes the slot's record when `matches` accepts it, in the same step as the read. */
function removeIf(
  storage: PendingStorage | null,
  scope: PendingScope,
  matches: (record: Readonly<Record<string, unknown>> | null) => boolean,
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
  if (!matches(isRecord(record) ? record : null)) return { status: "kept" };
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
  // an answer that proves nothing removes nothing, but a storage that failed is still said
  let status: PendingRemoval["status"] =
    removal.status === "unavailable" ? "unavailable" : proof === "none" ? "kept" : removal.status;
  let marked = false;
  if (isSoleDenial(attempt, state) && status === "kept") {
    const written = markDenied(storage, scope, attempt.key);
    if (written === undefined) status = "unavailable";
    else marked = written;
  }
  return marked ? { status, shared, marked: true } : { status, shared };
}

/** A plain denial of the only start there was: nothing else is claimed about it. */
export function isSoleDenial(attempt: PendingAttempt, state: ReturnActionState): boolean {
  return state.status === "error" && state.plain === true && !attempt.reused && attempt.start === 1;
}

/**
 * In one step with the read, and only while the slot still holds that key's one start. `true`: marked; `false`: there is
 * no such start to mark; `undefined`: the storage could not be used.
 */
function markDenied(
  storage: PendingStorage | null,
  scope: PendingScope,
  key: string,
): boolean | undefined {
  if (storage === null) return undefined;
  const raw = readSlot(storage, scope);
  if (typeof raw !== "string") return raw === null ? false : undefined;
  try {
    const record: unknown = JSON.parse(raw);
    if (!isRecord(record) || record["key"] !== key || record["starts"] !== 1) return false;
    storage.setItem(storageKey(scope), JSON.stringify({ ...record, denied: true }));
    return true;
  } catch {
    return undefined;
  }
}

/** Drops the record of a proven success that could not be removed when it was proven. Sends nothing. */
export function clearProven(
  storage: PendingStorage | null,
  scope: PendingScope,
  key: string,
): PendingRemoval {
  return removeIf(storage, scope, (record) => record !== null && record["key"] === key);
}

/**
 * The explicit discard: a person has reconciled the earlier operation and gives its key up. The slot must still hold
 * exactly the text they were shown — a record that changed in any way, or stopped being valid, is asked about again —
 * and it is read once and compared in the step that removes it.
 */
export function discardPending(
  storage: PendingStorage | null,
  scope: PendingScope,
  seen: string,
): PendingDiscard {
  if (storage === null) return { status: "unavailable" };
  const raw = readSlot(storage, scope);
  if (raw === undefined) return { status: "unavailable" };
  if (raw === null) return { status: "gone" };
  if (raw !== seen) return { status: "kept" };
  try {
    storage.removeItem(storageKey(scope));
  } catch {
    return { status: "unavailable" };
  }
  return { status: "cleared" };
}
