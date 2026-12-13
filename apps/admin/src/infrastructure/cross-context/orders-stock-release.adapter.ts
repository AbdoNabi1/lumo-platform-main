import { type Logger, logger as defaultLogger } from "@platform/utils";
import type { StockReleasePort } from "@platform/orders";
import type { StockCleanupRunner } from "./order-stock-cleanup";

/**
 * Real `StockReleasePort` (G-130, rewritten for Wave 3b-1b): when an order is cancelled, the stock it holds is
 * settled in ONE locked transaction — what already shipped is committed (on-hand falls), the remainder of the
 * reservation goes back to available. The work is `OrderStockCleanup.cleanupOrder`, run by a
 * {@link StockCleanupRunner} in a fresh tenant-scoped transaction (bounded whole-transaction retry).
 *
 * The port contract is "MUST NOT throw" (`AdvanceOrder` runs it best-effort after the cancellation commits).
 * So a failure here means "release refused": the whole transaction rolled back, the reservations are kept
 * untouched — never a partial release, never a `not_reserved` — and the durable cancel-cleanup consumer
 * (`inventory.cancel-cleanup`) settles it later. Problems are logged with ids only.
 *
 * Plan 3C (G-114): Checkout reserves an order's stock when it is placed, so a cancelled order really holds
 * stock — including an order Checkout itself cancels after a lost race for the last units.
 */
export class OrdersStockReleaseAdapter implements StockReleasePort {
  private readonly runner: StockCleanupRunner;
  private readonly logger: Logger;

  constructor(runner: StockCleanupRunner, logger: Logger = defaultLogger) {
    this.runner = runner;
    this.logger = logger;
  }

  async releaseOrderStock(orderId: string, tenantId: string): Promise<void> {
    try {
      const outcome = await this.runner.run(tenantId, orderId);
      if ("skipped" in outcome) {
        // A legacy/test reference that names no order: nothing was released, and nothing could have been reserved.
        this.logger.warn("OrdersStockReleaseAdapter: order not found; nothing released", {
          orderId,
        });
      }
    } catch {
      this.logger.warn(
        "OrdersStockReleaseAdapter: cleanup failed; reservations kept, the cancel-cleanup consumer retries",
        { orderId },
      );
    }
  }
}
