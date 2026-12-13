import type { RuntimeCore } from "./composition";
import type { ShipmentCommitReconciler } from "./inventory/shipment-commit-reconciler";

export interface ShipmentCommitReconcilerHandle {
  /**
   * Stops the timer, tells an in-flight tick to stop between attempts and AWAITS it (bounded by `stopTimeoutMs`, logged
   * if exceeded). The worker awaits this before it stops the delivery loop and disconnects from the database.
   */
  stop(): Promise<void>;
}

export interface StartShipmentCommitReconcilerOptions {
  /** How long `stop()` waits for the in-flight tick. Default 45 s: past a 30 s attempt transaction, inside a typical SIGKILL buffer. */
  readonly stopTimeoutMs?: number;
}

const DEFAULT_STOP_TIMEOUT_MS = 45_000;

/**
 * Wave 3b-1b-1: the worker's timer for the shipment-commit reconciler. Runs one tick at start and then every
 * `SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS` (ten minutes by default). Single-flight within the process: a tick that is
 * still running makes the next one return at once with a log line, so a slow sweep is never overlapped. NO distributed
 * lock (two workers may overlap; the order lock, the ledger claim and the marker make that safe).
 *
 * Shutdown-safe: `stop()` clears the timer, flips the flag the tick checks between attempts, and awaits the attempt that is
 * in flight, so the process never disconnects mid-transaction because of this timer.
 *
 * Started by `startWorker` only when the schema probe was ready.
 */
export function startShipmentCommitReconciler(
  core: Pick<RuntimeCore, "config" | "logger">,
  reconciler: ShipmentCommitReconciler,
  options: StartShipmentCommitReconcilerOptions = {},
): ShipmentCommitReconcilerHandle {
  const intervalMs = core.config.SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS;
  const stopTimeoutMs = options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS;
  let inFlight: Promise<void> | null = null;
  let stopping = false;

  const run = (): void => {
    if (stopping) return;
    if (inFlight !== null) {
      core.logger.info("inventory.shipment_commit.reconcile_skipped", {
        reason: "previous tick still running",
      });
      return;
    }
    const current = (async (): Promise<void> => {
      try {
        await reconciler.tick({ shouldStop: () => stopping });
      } catch (error) {
        // Class only: a message could carry data. The timer keeps going.
        core.logger.error("inventory.shipment_commit.reconcile_failed", {
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    })();
    inFlight = current;
    // Cleared AFTER the assignment above, even for a tick that fails synchronously (never leaves a stale "running").
    void current.finally(() => {
      if (inFlight === current) inFlight = null;
    });
  };

  run();
  const timer = setInterval(run, intervalMs);

  return {
    async stop(): Promise<void> {
      stopping = true;
      clearInterval(timer);
      const pending = inFlight;
      if (pending === null) return;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const abandoned = new Promise<"timeout">((resolve) => {
        timeout = setTimeout(() => resolve("timeout"), stopTimeoutMs);
      });
      try {
        const winner = await Promise.race([pending.then(() => "done" as const), abandoned]);
        if (winner === "timeout") {
          core.logger.error("inventory.shipment_commit.reconcile_stop_timeout", {
            timeoutMs: stopTimeoutMs,
          });
        }
      } finally {
        if (timeout !== undefined) clearTimeout(timeout);
      }
    },
  };
}
