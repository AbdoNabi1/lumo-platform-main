import type { Logger } from "@platform/utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeCore } from "./composition";
import type { ShipmentCommitReconciler } from "./inventory/shipment-commit-reconciler";
import { startShipmentCommitReconciler } from "./shipment-commit-reconciler-runtime";

const T0 = Date.parse("2026-12-13T10:00:00.000Z");
const INTERVAL = 600_000;

function fakeCore(intervalMs = INTERVAL) {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  const core = {
    config: { SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS: intervalMs },
    logger: logger as unknown as Logger,
  } as unknown as RuntimeCore;
  return { core, logger };
}

const REPORT = {
  tenantsVisited: 1,
  scanned: 0,
  attempted: 0,
  committed: 0,
  zeroEffect: 0,
  noop: 0,
  failed: 0,
  notReserved: 0,
  ambiguousVariant: 0,
  shortfall: 0,
  tenantErrors: 0,
  deferred: 0,
  stopped: false,
  durationMs: 0,
} as const;

/** A reconciler whose tick can be held open. */
function controllable() {
  const releases: (() => void)[] = [];
  const shouldStopSeen: (boolean | undefined)[] = [];
  let stopFlag: (() => boolean) | undefined;
  const tick = vi.fn(async (options?: { shouldStop?: () => boolean }) => {
    stopFlag = options?.shouldStop;
    shouldStopSeen.push(stopFlag?.());
    await new Promise<void>((resolve) => releases.push(resolve));
    return REPORT;
  });
  const reconciler: ShipmentCommitReconciler = { tick };
  return {
    reconciler,
    tick,
    releaseAll: () => {
      while (releases.length > 0) releases.shift()?.();
    },
    isStopping: () => stopFlag?.() ?? false,
    shouldStopSeen,
  };
}

beforeEach(() => {
  expect.hasAssertions();
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe("shipment-commit reconciler timer", () => {
  it("ticks once immediately at start, then every interval", async () => {
    const { core } = fakeCore();
    const tick = vi.fn(async () => REPORT);

    const handle = startShipmentCommitReconciler(core, { tick });
    expect(tick).toHaveBeenCalledTimes(1); // at start, before any interval elapsed

    await vi.advanceTimersByTimeAsync(INTERVAL - 1);
    expect(tick).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(tick).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(INTERVAL * 3);
    expect(tick).toHaveBeenCalledTimes(5);

    await handle.stop();
  });

  it("uses the configured interval", async () => {
    const { core } = fakeCore(60_000);
    const tick = vi.fn(async () => REPORT);

    const handle = startShipmentCommitReconciler(core, { tick });
    await vi.advanceTimersByTimeAsync(180_000);

    expect(tick).toHaveBeenCalledTimes(4);
    await handle.stop();
  });

  it("is single-flight: a tick that is still running makes the next one return at once, with a log line", async () => {
    const { core, logger } = fakeCore(60_000);
    const held = controllable();

    const handle = startShipmentCommitReconciler(core, held.reconciler);
    await vi.advanceTimersByTimeAsync(180_000); // three interval ticks while the first is still open

    expect(held.tick).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith("inventory.shipment_commit.reconcile_skipped", {
      reason: "previous tick still running",
    });
    expect(
      logger.info.mock.calls.filter((c) => c[0] === "inventory.shipment_commit.reconcile_skipped"),
    ).toHaveLength(3);

    held.releaseAll();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(held.tick).toHaveBeenCalledTimes(2); // free again
    held.releaseAll();
    await handle.stop();
  });

  it("a tick that throws is logged (error class only) and the timer keeps going", async () => {
    const { core, logger } = fakeCore(60_000);
    const tick = vi
      .fn<() => Promise<typeof REPORT>>()
      .mockRejectedValueOnce(new TypeError("directory said secret-data"))
      .mockResolvedValue(REPORT);

    const handle = startShipmentCommitReconciler(core, { tick });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(logger.error).toHaveBeenCalledWith("inventory.shipment_commit.reconcile_failed", {
      error: "TypeError",
    });
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("secret-data");
    expect(tick).toHaveBeenCalledTimes(2);
    await handle.stop();
  });

  it("a tick that throws SYNCHRONOUSLY never leaves the timer believing a tick is still running", async () => {
    const { core, logger } = fakeCore(60_000);
    const tick = vi
      .fn<() => Promise<typeof REPORT>>()
      .mockImplementationOnce(() => {
        throw new TypeError("not even a promise");
      })
      .mockResolvedValue(REPORT);

    const handle = startShipmentCommitReconciler(core, { tick });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(logger.error).toHaveBeenCalledWith("inventory.shipment_commit.reconcile_failed", {
      error: "TypeError",
    });
    expect(tick).toHaveBeenCalledTimes(2); // the next interval ran: it was not skipped as "still running"
    expect(logger.info).not.toHaveBeenCalledWith(
      "inventory.shipment_commit.reconcile_skipped",
      expect.anything(),
    );
    await handle.stop();
  });

  it("stop() clears the timer: nothing ticks afterwards", async () => {
    const { core } = fakeCore();
    const tick = vi.fn(async () => REPORT);
    const handle = startShipmentCommitReconciler(core, { tick });

    await handle.stop();
    await vi.advanceTimersByTimeAsync(INTERVAL * 5);

    expect(tick).toHaveBeenCalledTimes(1);
  });

  it("stop() awaits the in-flight tick and tells it to stop between attempts", async () => {
    const { core } = fakeCore();
    const held = controllable();
    const handle = startShipmentCommitReconciler(core, held.reconciler);
    expect(held.isStopping()).toBe(false);

    let stopped = false;
    const stopping = handle.stop().then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(held.isStopping()).toBe(true); // the loop would exit before its next attempt
    expect(stopped).toBe(false); // …but stop() does not return while the current attempt runs

    held.releaseAll();
    await stopping;
    expect(stopped).toBe(true);
  });

  it("stop() while idle resolves immediately", async () => {
    const { core } = fakeCore();
    const tick = vi.fn(async () => REPORT);
    const handle = startShipmentCommitReconciler(core, { tick });
    await vi.advanceTimersByTimeAsync(0);

    await expect(handle.stop()).resolves.toBeUndefined();
  });

  it("stop() is bounded: a tick that never ends is abandoned after the timeout, with an error log", async () => {
    const { core, logger } = fakeCore();
    const held = controllable();
    const handle = startShipmentCommitReconciler(core, held.reconciler, { stopTimeoutMs: 5_000 });

    let done = false;
    const stopping = handle.stop().then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(4_999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await stopping;

    expect(done).toBe(true);
    expect(logger.error).toHaveBeenCalledWith("inventory.shipment_commit.reconcile_stop_timeout", {
      timeoutMs: 5_000,
    });
  });

  it("does not start a new tick after stop even if an interval fires while the old one is draining", async () => {
    const { core } = fakeCore(60_000);
    const held = controllable();
    const handle = startShipmentCommitReconciler(core, held.reconciler);

    const stopping = handle.stop();
    await vi.advanceTimersByTimeAsync(300_000);
    held.releaseAll();
    await stopping;

    expect(held.tick).toHaveBeenCalledTimes(1);
  });
});
