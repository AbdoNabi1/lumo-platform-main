import { ConcurrencyError } from "@platform/utils";

/** Postgres SQLSTATEs that mean "nothing was wrong with the request, run the whole transaction again". */
const RETRYABLE_SQLSTATES: ReadonlySet<string> = new Set([
  "55P03", // lock_not_available (the Orders row lock's lock_timeout)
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
 * True for the failures a WHOLE transaction attempt is worth repeating on a fresh transaction: an
 * optimistic-lock `ConcurrencyError`, Prisma `P2034` (write conflict / deadlock), and a Postgres lock
 * timeout / deadlock / serialization failure however Prisma wrapped it (raw-query errors carry the
 * SQLSTATE in `meta.code`; ORM statements may surface only the message). Duck-typed on purpose: the
 * application layer must not import Prisma. A CHECK/unique violation, a statement timeout or a
 * programming error is NOT retryable. Same rule as Inventory's classifier; kept local so the two
 * contexts stay independent.
 */
export function isRetryableAttemptError(error: unknown, depth = 0): boolean {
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
  return isRetryableAttemptError(error["cause"], depth + 1);
}

/**
 * Bounded retry of a WHOLE read-transition-write attempt (each attempt opens its own fresh
 * transaction; a failed one is already rolled back and is never reused). Retried: an optimistic-lock
 * `ConcurrencyError` (`PrismaFulfillmentOrderRepository.save` when a concurrent writer advanced the
 * row's `version`) and — since the dispatch paths take the Orders row lock — a lock timeout, a
 * deadlock or Prisma `P2034`. Any other error (including a Result-channel domain rejection, which is
 * returned not thrown) propagates immediately. One copy for the whole fulfillment context.
 */
export async function withConcurrencyRetry<T>(
  maxAttempts: number,
  attempt: () => Promise<T>,
): Promise<T> {
  for (let i = 1; i <= maxAttempts; i += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (!isRetryableAttemptError(error) || i === maxAttempts) {
        throw error;
      }
    }
  }
  throw new Error("unreachable");
}
