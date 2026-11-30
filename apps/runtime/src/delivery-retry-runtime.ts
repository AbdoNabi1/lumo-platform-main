import type { RetrySweepReport } from "@platform/tracking";
import type { RuntimeCore } from "./composition";
import { RETRY_LOCK_TTL_MS } from "./delivery-retry-bounds";

export interface DeliveryRetryHandle {
  stop(): void;
}

/** The shared name of the single-flight lock: one sweeper at a time across every worker. */
export const DELIVERY_RETRY_LOCK_KEY = "tracking-delivery-retry";

/**
 * Tracking P1-D2: the worker's timer for the durable per-destination retry. On every tick it takes the
 * `tracking-delivery-retry` lock (the same `RedisDistributedLock` the outbox relay and the scheduler's
 * jobs use) and runs one `sweep` pass; another worker holding the lock is not a failure.
 *
 * The lock is efficiency, not correctness. If it is lost mid-pass, or Redis is unreachable and the pass
 * runs twice at once, the claim itself (`FOR UPDATE SKIP LOCKED` + a lease, `PrismaDeliveryRetryQueue`)
 * still hands each due row to exactly one sweeper, and a row is only ever re-sent under the unchanged
 * event id, which the vendor deduplicates.
 *
 * Runs under both `EVENT_TRANSPORT` values: parking and sweeping depend on the database, not on the
 * broker. Logs are counts only — the queue rows and these logs carry no payload and no identity.
 */
export function startDeliveryRetrySweep(
  core: RuntimeCore,
  sweep: (heartbeat: () => Promise<boolean>) => Promise<RetrySweepReport>,
): DeliveryRetryHandle {
  const intervalMs = core.config.TRACKING_RETRY_SWEEP_INTERVAL_MS;
  let passRunning = false;

  const tick = async (): Promise<void> => {
    if (passRunning) return; // a slow pass is not overlapped by the next tick
    passRunning = true;
    try {
      // A short lock, RENEWED by the pass before every claim and every entry (`heartbeat`): its size is the longest
      // single unit of work (`delivery-retry-bounds.ts`), not the whole pass, so a crashed worker's successor waits
      // minutes rather than a full budget, and a pass that loses the lock stops instead of running unguarded.
      const handle = await core.distributedLock.acquire(DELIVERY_RETRY_LOCK_KEY, RETRY_LOCK_TTL_MS);
      if (handle === null) return; // another worker is sweeping
      const heartbeat = async (): Promise<boolean> => {
        try {
          return await handle.extend(RETRY_LOCK_TTL_MS);
        } catch {
          return false; // Redis unreachable: not holding the lock any more as far as this pass can tell
        }
      };
      try {
        const report = await sweep(heartbeat);
        if (report.claimed > 0 || report.errored > 0) {
          core.logger.info("tracking delivery retry sweep", { ...report });
        }
      } finally {
        await handle.release();
      }
    } catch (error) {
      core.logger.error("tracking delivery retry sweep failed", {
        error: error instanceof Error ? error.name : "unknown",
      });
    } finally {
      passRunning = false;
    }
  };

  const timer = setInterval(() => void tick(), intervalMs);
  return { stop: () => clearInterval(timer) };
}
