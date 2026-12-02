/**
 * Wave 3a-2: pure functions shared by the admin write path, the levels read model and the stock summaries.
 *
 * A stock row is a physical `InventoryItem`. `variantId = null` marks a LEGACY product-level row (stock written
 * before variants were tracked). These functions decide, per product, which variant a row belongs to. They
 * deliberately do NOT replace `resolveStockRow` (`./resolve-stock-row`), which keeps serving the legacy internal
 * callers (orders, checkout, seed) unchanged.
 */

/** One physical stock row as read back (no reservations; `available = onHand - reserved`). */
export interface StockLevelRecord {
  readonly itemId: string;
  readonly productId: string;
  /** `null` = legacy product-level row. */
  readonly variantId: string | null;
  readonly warehouseId: string;
  readonly onHand: number;
  readonly reserved: number;
}

export interface ResolutionVariant {
  readonly id: string;
  readonly tracksInventory: boolean;
}

export interface ResolvedLevel {
  readonly itemId: string;
  readonly warehouseId: string;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
  /** `"legacy"` = a null row mapped to the product's SOLE variant. */
  readonly source: "exact" | "legacy";
}

export interface UnassignedLevel {
  readonly itemId: string;
  readonly productId: string;
  readonly warehouseId: string;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}

export interface ProductResolution {
  /**
   * Every variant of the product has an entry (possibly empty). Untracked variants are resolved too; consumers
   * decide totals.
   */
  readonly byVariant: ReadonlyMap<string, readonly ResolvedLevel[]>;
  /** Legacy rows that belong to no single variant (read-only, counted once). */
  readonly unassigned: readonly UnassignedLevel[];
}

/**
 * READ rule (A2.7 + R7). Per warehouse: exact `variantRef` rows win; the null row maps to the sole variant ONLY
 * when `variants.length === 1` AND that variant has no exact row there; every other null row is UNASSIGNED
 * (including exact + legacy). Exact rows whose variant is not in `variants` (deleted variant) are ignored. Each
 * physical row appears exactly once across `byVariant` ∪ `unassigned`.
 */
export function resolveProductLevels(input: {
  readonly productId: string;
  readonly variants: readonly ResolutionVariant[];
  /** Already filtered to this product. */
  readonly records: readonly StockLevelRecord[];
}): ProductResolution {
  const variantIds = new Set(input.variants.map((variant) => variant.id));
  const soleVariant = input.variants.length === 1 ? input.variants[0] : undefined;
  const byVariant = new Map<string, ResolvedLevel[]>(
    input.variants.map((variant) => [variant.id, []]),
  );
  const unassigned: UnassignedLevel[] = [];

  const exactKeys = new Set<string>();
  for (const record of input.records) {
    if (record.variantId !== null && variantIds.has(record.variantId)) {
      exactKeys.add(`${record.variantId}\u0000${record.warehouseId}`);
    }
  }

  const mappedLegacy = new Set<string>();
  for (const record of input.records) {
    if (record.variantId !== null) {
      if (!variantIds.has(record.variantId)) continue;
      byVariant.get(record.variantId)?.push(toResolved(record, "exact"));
      continue;
    }
    const canMapToSole =
      soleVariant !== undefined &&
      !exactKeys.has(`${soleVariant.id}\u0000${record.warehouseId}`) &&
      !mappedLegacy.has(record.warehouseId);
    if (canMapToSole) {
      mappedLegacy.add(record.warehouseId);
      byVariant.get(soleVariant.id)?.push(toResolved(record, "legacy"));
    } else {
      unassigned.push({
        itemId: record.itemId,
        productId: input.productId,
        warehouseId: record.warehouseId,
        onHand: record.onHand,
        reserved: record.reserved,
        available: record.onHand - record.reserved,
      });
    }
  }
  return { byVariant, unassigned };
}

function toResolved(record: StockLevelRecord, source: "exact" | "legacy"): ResolvedLevel {
  return {
    itemId: record.itemId,
    warehouseId: record.warehouseId,
    onHand: record.onHand,
    reserved: record.reserved,
    available: record.onHand - record.reserved,
    source,
  };
}

/**
 * WRITE rule for the NEW admin path only. `rows` = the product's rows at ONE warehouse. exact(variantId) → it;
 * else, only when `productHasSingleVariant`, the null row; else `null` (the caller creates the exact row, or 404s
 * in mode "onHand"). Never selects a multi-variant legacy row.
 */
export function writableRow<T extends { readonly variantRef: string | null }>(
  rows: readonly T[],
  target: { readonly variantId: string; readonly productHasSingleVariant: boolean },
): T | null {
  const exact = rows.find((row) => row.variantRef === target.variantId);
  if (exact !== undefined) return exact;
  if (!target.productHasSingleVariant) return null;
  return rows.find((row) => row.variantRef === null) ?? null;
}
