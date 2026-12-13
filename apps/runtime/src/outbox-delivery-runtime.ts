import { PrismaOutboxDeliveryQueue } from "@platform/db";
import type { HealthCheck } from "@platform/health";
import { DEFAULT_RETRY_SCHEDULE } from "@platform/kafka";
import {
  OutboxDeliveryRelay,
  type DirectConsumer,
  type OutboxDeliveryQueue,
} from "@platform/messaging";
import type { RuntimeCore } from "./composition";

export interface OutboxDeliveryHandle {
  /**
   * Stops polling and DRAINS: resolves only once the pass that is in flight (if any) has settled and released its lock,
   * so a caller that goes on to disconnect from the database never cuts a handler's transaction off. Bounded by
   * `stopTimeoutMs`; when that is exceeded the overrun is logged and the promise still resolves (a process that has been
   * asked to stop cannot wait forever). A timer stop alone is not a drain.
   */
  stop(): Promise<void>;
  /** Readiness: unhealthy while the most recent pass failed (database unreachable, say). */
  healthCheck(): HealthCheck;
}

/**
 * A pass holds the lock for as long as its handlers take, which is not bounded by the poll
 * interval the way a Kafka publish is. A minute covers a full batch of slow handlers; a crashed
 * worker's successor waits at most that long before taking over.
 */
const MIN_LOCK_TTL_MS = 60_000;

/**
 * How long `stop()` waits for the in-flight pass. A pass is sequential over its batch, so this bounds the wait, not the
 * work: it is shorter than the lock TTL and, with the reconciler's own wait, inside the runbook's draining window.
 */
const DEFAULT_STOP_TIMEOUT_MS = 30_000;

export interface OutboxDeliveryOptions {
  readonly stopTimeoutMs?: number;
}

/**
 * The broker-less event transport (`EVENT_TRANSPORT=postgres`): on a timer, hands every due
 * `platform.outbox` row to the consumers registered for its topic, in this process.
 *
 * It exists for a deployment that cannot run a Kafka-compatible broker. The producer side is
 * untouched — every repository still appends to the outbox inside its aggregate transaction
 * (ADR-0003) — and so are the consumers: the SAME runtimes the Kafka path builds are handed over
 * here, so a consumer added to the worker is delivered to under either transport without a second
 * registration. Inbox idempotency, the atomic handler path and the `platform.dead_letters` row
 * are all the consumer runtime's and behave identically.
 *
 * What is given up relative to Kafka, stated rather than implied:
 * - **No broker copy of anything.** No topic retention to replay from, no `.dlq` topic (the
 *   dead-letter ROW is still written), no consumer-group lag metric. The outbox table is the only
 *   record, and the scheduler prunes delivered rows after `OUTBOX_RETENTION_DAYS`.
 * - **One process does the work.** Delivery is sequential within a pass and single-flight across
 *   workers, so throughput is one row at a time. A second worker adds availability, not speed.
 * - **Nothing outside the outbox arrives.** The standalone `apps/collector` publishes straight to
 *   the broker and is not served by this transport; tracking events reach the relay through the
 *   runtime API's `POST /public/tracking/collect` (Tracking P1-D1), which appends them to the outbox.
 *   (Formerly: the collector publishes straight to the
 *   broker, so tracking ingest could not run on this transport; `config.ts` used to refuse it.)
 * - **A consumer registered later does not see earlier rows** — a row on a topic nobody subscribes
 *   to is marked delivered immediately.
 *
 * Single-flight: the same `outbox-relay` lock the Kafka relay uses (the two must never drain the
 * same table at once), plus an in-process guard so a slow pass is not overlapped by the next tick.
 * The lock is efficiency, not correctness (`RedisDistributedLock`): if it is lost mid-pass a second
 * worker redelivers, and the consumers' inboxes absorb it.
 */
export function startOutboxDelivery(
  core: RuntimeCore,
  consumers: readonly DirectConsumer[],
  queue: OutboxDeliveryQueue = new PrismaOutboxDeliveryQueue(core.prisma),
  options: OutboxDeliveryOptions = {},
): OutboxDeliveryHandle {
  const relay = new OutboxDeliveryRelay({
    queue,
    consumers,
    clock: core.clock,
    logger: core.logger,
    retryDelaysMs: DEFAULT_RETRY_SCHEDULE.delaysMs,
    batchSize: core.config.OUTBOX_RELAY_BATCH_SIZE,
  });

  const intervalMs = core.config.OUTBOX_RELAY_INTERVAL_MS;
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  /** The pass in flight, if any: what `stop()` drains. Never rejects (a pass logs and absorbs its own failure). */
  let inFlight: Promise<void> | null = null;
  let stopping = false;
  let lastError: string | null = null;

  const pass = async (): Promise<void> => {
    try {
      const handle = await core.distributedLock.acquire(
        "outbox-relay",
        Math.max(intervalMs * 2, MIN_LOCK_TTL_MS),
      );
      if (handle === null) return; // another worker is draining — not a failure
      try {
        const report = await relay.drainOnce();
        const settled = report.delivered + report.unrouted + report.deadLettered;
        if (settled > 0 || report.deferred > 0) {
          core.logger.info("outbox delivery pass", { ...report });
        }
        if (settled > 0) core.metrics.recordOutboxPublished(settled);
        lastError = null;
      } finally {
        await handle.release();
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      core.logger.error("outbox delivery failed", { error: lastError });
      core.metrics.recordOutboxRelayFailure();
    }
  };

  const tick = (): void => {
    // A slow pass is not overlapped by the next tick, and nothing new starts once stop() was called.
    if (stopping || inFlight !== null) return;
    const current = pass();
    inFlight = current;
    void current.finally(() => {
      if (inFlight === current) inFlight = null;
    });
  };

  const timer = setInterval(tick, intervalMs);

  return {
    stop: async (): Promise<void> => {
      stopping = true;
      clearInterval(timer);
      const pending = inFlight;
      if (pending === null) return;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const overrun = new Promise<"timeout">((resolve) => {
        timeout = setTimeout(() => resolve("timeout"), stopTimeoutMs);
      });
      try {
        const winner = await Promise.race([pending.then(() => "drained" as const), overrun]);
        if (winner === "timeout") {
          core.logger.error("outbox delivery stop timed out", { timeoutMs: stopTimeoutMs });
        }
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
      }
    },
    healthCheck: () => ({
      name: "outbox-delivery",
      probe: (): Promise<void> =>
        lastError === null
          ? Promise.resolve()
          : Promise.reject(new Error(`last delivery pass failed: ${lastError}`)),
    }),
  };
}
