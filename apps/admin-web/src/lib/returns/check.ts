/**
 * Tiny runtime shape checks for the returns validators (the plural read and the write proofs). A missing field fails
 * every check except the ones that say otherwise, so "not sent" can never read as "empty". Client-safe.
 */
export type Check = (value: unknown) => boolean;

export function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export const text: Check = (value) => typeof value === "string";
export const filled: Check = (value) => typeof value === "string" && value.length > 0;
export const flag: Check = (value) => typeof value === "boolean";
export const finite: Check = (value) => typeof value === "number" && Number.isFinite(value);
export const count: Check = (value) => Number.isSafeInteger(value) && (value as number) >= 0;
export const positive: Check = (value) => Number.isSafeInteger(value) && (value as number) > 0;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const uuid: Check = (value) => typeof value === "string" && UUID.test(value);

/**
 * A key that reaches the API byte for byte: 1-200 visible ASCII characters. A header would trim or refuse anything else,
 * and a trimmed-away key turns a keyed create into an unkeyed one. Nothing is normalised here: a bad key is rejected.
 */
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{1,200}$/;
export function isIdempotencyKey(value: unknown): value is string {
  return typeof value === "string" && IDEMPOTENCY_KEY.test(value);
}

/** Lowercases a UUID-shaped ref; any other text is unchanged (the domain's own `canonicalRef`). */
export function canonicalRef(ref: string): string {
  return UUID.test(ref) ? ref.toLowerCase() : ref;
}

export function oneOf(...allowed: readonly string[]): Check {
  return (value) => typeof value === "string" && allowed.includes(value);
}

export function nullable(check: Check): Check {
  return (value) => value === null || check(value);
}

/** A field an older server does not send: absent, or passing the check. `null` is not absent. */
export function optional(check: Check): Check {
  return (value) => value === undefined || check(value);
}

export function listOf(check: Check): Check {
  return (value) => Array.isArray(value) && value.every(check);
}

/** Every named field passes its check; fields the server adds later are allowed. */
export function shape(fields: Readonly<Record<string, Check>>): Check {
  return (value) =>
    isRecord(value) && Object.entries(fields).every(([name, check]) => check(value[name]));
}
