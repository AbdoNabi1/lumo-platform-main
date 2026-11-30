/**
 * The shopper's idempotency keys for ONE attempt to complete a checkout and ONE attempt to open its
 * payment. Client-safe on purpose (no imports): the checkout view generates and keeps them, the
 * Server Actions only validate their shape.
 *
 * Why they live in `sessionStorage` under the checkout session id: a completion that timed out may
 * still be running on the server. Retrying it with a NEW key would not meet the original request at
 * the transport (it only protects equal keys), so two orders could be created. The same key, sent
 * again for every retry after an ambiguous outcome - also after a reload of the tab - makes the
 * server answer "already in flight" or replay the finished answer. A new key is generated only
 * after a definitive refusal that needs the checkout changed (`clearAttemptKey`).
 *
 * The key is a random UUID: unguessable, and ownership of the checkout is still checked by the
 * guest session on every call that is actually executed.
 */
export type AttemptKind = "complete" | "payment";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** True for a canonical UUID string (what both sides accept as an attempt key). */
export function isAttemptKey(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

/** Kept in memory when `sessionStorage` is unavailable (private mode, blocked storage): per page load only. */
const memory = new Map<string, string>();

function storageKey(kind: AttemptKind, checkoutSessionId: string): string {
  return `morbeh.checkout.${kind}-attempt.${checkoutSessionId}`;
}

function storage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function newKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  // `randomUUID` needs a secure context; the bytes below are the same v4 shape.
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The stored key of this attempt, or `null` when none was started (or it was cleared). */
export function peekAttemptKey(kind: AttemptKind, checkoutSessionId: string): string | null {
  const name = storageKey(kind, checkoutSessionId);
  let stored: string | null | undefined;
  try {
    stored = storage()?.getItem(name);
  } catch {
    stored = undefined;
  }
  const value = stored ?? memory.get(name) ?? null;
  return isAttemptKey(value) ? value : null;
}

/** The key of this attempt: the stored one, or a fresh one stored now. Every retry gets the same. */
export function attemptKey(kind: AttemptKind, checkoutSessionId: string): string {
  const existing = peekAttemptKey(kind, checkoutSessionId);
  if (existing !== null) return existing;
  const name = storageKey(kind, checkoutSessionId);
  const key = newKey();
  memory.set(name, key);
  try {
    storage()?.setItem(name, key);
  } catch {
    // Storage full or blocked: the in-memory copy still serves this page load.
  }
  return key;
}

/** Ends the attempt: the next `attemptKey` is a new key. Only after a definitive refusal. */
export function clearAttemptKey(kind: AttemptKind, checkoutSessionId: string): void {
  const name = storageKey(kind, checkoutSessionId);
  memory.delete(name);
  try {
    storage()?.removeItem(name);
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}
