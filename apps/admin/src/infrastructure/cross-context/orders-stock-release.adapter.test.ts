import { describe, expect, it, vi } from "vitest";
import type { Logger } from "@platform/utils";
import type { CleanupOutcome, StockCleanupRunner } from "./order-stock-cleanup";
import { OrdersStockReleaseAdapter } from "./orders-stock-release.adapter";

function logger() {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  log.child.mockReturnValue(log);
  return log as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
}

function adapterWith(run: StockCleanupRunner["run"]) {
  const log = logger();
  const runner = { run: vi.fn(run) };
  return { adapter: new OrdersStockReleaseAdapter(runner, log), runner, log };
}

const settled: CleanupOutcome = { commits: [], released: 2, units: 5 };

/** Wave 3b-1b (R7): the cancellation release delegates to the single-transaction stock cleanup. */
describe("OrdersStockReleaseAdapter", () => {
  it("hands the order to the runner for its tenant and says nothing when it settles", async () => {
    expect.hasAssertions();
    const { adapter, runner, log } = adapterWith(() => Promise.resolve(settled));

    await adapter.releaseOrderStock("order-1", "tenant-a");

    expect(runner.run).toHaveBeenCalledTimes(1);
    expect(runner.run).toHaveBeenCalledWith("tenant-a", "order-1");
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("an order that names nothing is logged and nothing is claimed released", async () => {
    expect.hasAssertions();
    const { adapter, log } = adapterWith(() => Promise.resolve({ skipped: "order_not_found" }));

    await expect(adapter.releaseOrderStock("legacy-1", "tenant-a")).resolves.toBeUndefined();

    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("order not found"), {
      orderId: "legacy-1",
    });
  });

  it.each([
    ["an async rejection", () => Promise.reject(new Error("db down"))],
    [
      "a synchronous throw (the runner is not wired yet)",
      () => {
        throw new Error("cleanup requested before wireFulfillment() completed");
      },
    ],
  ])(
    "%s never escapes: the port contract is MUST NOT throw; the failure is logged with ids only",
    async (_name, run) => {
      expect.hasAssertions();
      const { adapter, log } = adapterWith(run);

      await expect(adapter.releaseOrderStock("order-1", "tenant-a")).resolves.toBeUndefined();

      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("reservations kept"), {
        orderId: "order-1",
      });
      expect(JSON.stringify(log.warn.mock.calls)).not.toContain("db down");
    },
  );

  it("makes no read or release of its own — the runner is the only collaborator", async () => {
    expect.hasAssertions();
    const { adapter, runner } = adapterWith(() => Promise.resolve(settled));

    await adapter.releaseOrderStock("order-1", "tenant-a");

    expect(Object.keys(adapter as object).sort()).toEqual(["logger", "runner"]);
    expect(runner.run).toHaveBeenCalledTimes(1);
  });
});
