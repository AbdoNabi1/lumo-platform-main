import { ConcurrencyError } from "@platform/utils";

/**
 * Local copy of Inventory's `isRetryableTransactionError`/`withTransactionRetry` (`services/inventory/src/application/
 * transaction-retry.ts`): this codebase duplicates such helpers instead of sharing them across contexts, and Returns may
 * not import `@platform/inventory`. `apps/admin` pins the two implementations to the SAME verdicts in a parity test.
 */

/** Postgres SQLSTATEs that mean "nothing was wrong with the request, run the whole transaction again". */
const RETRYABLE_SQLSTATES: ReadonlySet<string> = new Set([
  "55P03", // lock_not_available (lock_timeout)
  "40P01", // deadlock_detected
  "40001", // serialization_failure
]);
const RETRYABLE_MESSAGE =
  /\b(55P03|40P01|40001)\b|lock timeout|deadlock detected|could not serialize access/i;
const MAX_CAUSE_DEPTH = 5;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * True for the failures a WHOLE transaction attempt is worth repeating on a fresh transaction: an optimistic-lock
 * `ConcurrencyError`, Prisma `P2034`, and a Postgres lock timeout / deadlock / serialization failure however Prisma
 * wrapped it. Anything else — a CHECK/unique violation, a statement timeout, a programming error — is NOT retryable.
 */
export function isRetryableTransactionError(error: unknown, depth = 0): boolean {
  if (error instanceof ConcurrencyError) return true;
  if (!isRecord(error) || depth > MAX_CAUSE_DEPTH) return false;
  const code = error["code"];
  if (code === "P2034") return true;
  if (typeof code === "string" && RETRYABLE_SQLSTATES.has(code)) return true;
  const meta = error["meta"];
  if (isRecord(meta)) {
    const metaCode = meta["code"];
    if (typeof metaCode === "string" && RETRYABLE_SQLSTATES.has(metaCode)) return true;
  }
  const message = error["message"];
  if (typeof message === "string" && RETRYABLE_MESSAGE.test(message)) return true;
  return isRetryableTransactionError(error["cause"], depth + 1);
}

/**
 * Runs `attempt` up to `maxAttempts` times, repeating only after a retryable failure. `attempt` must open its own
 * fresh transaction each time: a failed attempt's transaction is already rolled back and is never reused. A returned
 * `Result` error (a refusal) is a value, never retried.
 */
export async function withTransactionRetry<T>(
  maxAttempts: number,
  attempt: () => Promise<T>,
): Promise<T> {
  for (let i = 1; i <= maxAttempts; i += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (!isRetryableTransactionError(error) || i === maxAttempts) throw error;
    }
  }
  throw new Error("unreachable");
}
