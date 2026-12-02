import type { StockLevelRecord } from "./stock-level-resolution";

/** Declared once in `stock-level-resolution.ts` (T2-B); re-exported here so readers import the read port's types from one place. */
export type { StockLevelRecord } from "./stock-level-resolution";

export interface StockLevelQuery {
  /** 1..100 distinct product ids. */
  readonly productIds: readonly string[];
  /** Narrows to one location. */
  readonly warehouseId?: string;
}

/**
 * Wave 3a-2 T3-B: ONE batched, tenant-scoped read of the physical stock rows of many products (no reservations).
 * A separate port, implemented by both item repositories, so the many `InventoryItemRepository` fakes need no new
 * method. `variantId: null` rows are legacy product-level rows; deciding which variant they belong to is
 * `resolveProductLevels`' job, not the reader's.
 */
export interface StockLevelReader {
  findLevels(
    query: StockLevelQuery,
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly StockLevelRecord[]>;
}
