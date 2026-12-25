import type { InventoryAdjustmentEntry } from "./stock-adjustment";

/**
 * Read side of the order ledger: every system movement (`order_shipment`, `order_return`, `order_refund`) of ONE order. Kept as its
 * own port so a coordinator that only needs the ledger (never the staff history) depends on this narrow shape;
 * `InventoryAdjustmentLog` extends it.
 */
export interface OrderLedgerReader {
  /**
   * Every `order_shipment`, `order_return` and `order_refund` row of one order, any item, tenant-scoped, inside the caller's open
   * tenant transaction (`tx` REQUIRED). `orderRefs` = the canonical lowercase order UUID plus the historical spellings
   * (case aliases) the caller discovered; matched by EXACT string equality (`order_ref = ANY(orderRefs)`, case
   * sensitive, never lower-cased here) so the `inventory_adjustments_order_ledger_idx` partial index serves it.
   * Oldest first: `ORDER BY created_at ASC, id ASC`. Empty/blank refs are dropped; no refs ⇒ `[]` without a query.
   *
   * Documented exception (amendments-4 L-A8): the argument order is `(tenantId, orderRefs, tx)`, unlike the log's other
   * methods (`..., tenantId, tx`).
   */
  findOrderLedger(
    tenantId: string,
    orderRefs: readonly string[],
    tx: unknown,
  ): Promise<readonly InventoryAdjustmentEntry[]>;
}
