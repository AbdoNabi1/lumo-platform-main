import type { InventoryAdjustmentAppend, InventoryAdjustmentEntry } from "./stock-adjustment";

/** Decoded history cursor; the wire form (base64url JSON) is built by the T3 read path. */
export interface HistoryCursor {
  /** ISO-8601 UTC with milliseconds (round-trips `new Date(x).toISOString()`). */
  readonly createdAt: string;
  /** UUID of the last emitted row. */
  readonly id: string;
}

export interface InventoryAdjustmentQuery {
  /** Nonempty. */
  readonly productId?: string;
  /** Nonempty; requires `productId` (validated by the use case). */
  readonly variantId?: string;
  /** Nonempty. */
  readonly warehouseId?: string;
  /**
   * One-variant drawer only: legacy (variant_ref NULL) physical item ids of this product that map to the variant
   * (R7). Matches `(variant_ref = variantId) OR (variant_ref IS NULL AND item_id IN legacyItemIds)`.
   */
  readonly legacyItemIds?: readonly string[];
  /** Already normalised to 1..100. */
  readonly first: number;
  readonly after?: HistoryCursor;
}

/**
 * Append-only history of staff stock changes. Persisted in the SAME transaction as the stock change (A2.1/A2.3);
 * rows are never updated or deleted by the app.
 */
export interface InventoryAdjustmentLog {
  /**
   * `tx` is REQUIRED (positional, not optional): history shares the item/outbox transaction. The Prisma adapter
   * additionally throws when it is undefined/null at runtime.
   */
  record(
    entries: readonly InventoryAdjustmentAppend[],
    tenantId: string,
    tx: unknown,
  ): Promise<void>;
  /**
   * Newest first: `ORDER BY created_at DESC, id DESC`. Returns up to `query.first + 1` rows (the caller
   * over-fetches by one, the same convention as the item repository's `list`). Joins `tx` when given, else uses a
   * tenant-scoped read.
   */
  list(
    query: InventoryAdjustmentQuery,
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly InventoryAdjustmentEntry[]>;
}
