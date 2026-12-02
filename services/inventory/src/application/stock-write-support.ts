import { ValidationError } from "@platform/utils";
import type { InventoryItem } from "../domain/inventory-item";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import type {
  InventoryAdjustmentAppend,
  StockAdjustmentKind,
  StockAdjustmentReason,
} from "../domain/stock-adjustment";
import { writableRow } from "../domain/stock-level-resolution";

/** The target of one stock write (the part shared by receive, adjust and both transfer legs). */
export interface WriteTarget {
  readonly tenantId: string;
  readonly productId: string;
  readonly warehouseId: string;
  readonly variantId?: string;
  /** Present ONLY on the new admin path (R7): selects the full-product write rule. */
  readonly productHasSingleVariant?: boolean;
}

/** `productHasSingleVariant` names the admin path, which always names the effective variant too. */
export function checkTargetShape(target: {
  readonly variantId?: string;
  readonly productHasSingleVariant?: boolean;
}): ValidationError | null {
  if (target.productHasSingleVariant !== undefined && target.variantId === undefined) {
    return new ValidationError("A variant is required", [
      { field: "variantId", message: "is required when the product's variants are known" },
    ]);
  }
  return null;
}

/**
 * Loads the stock row a write edits.
 *
 * - Admin path (`productHasSingleVariant` defined): `writableRow` over the product's rows at this warehouse — the
 *   variant's exact row, or the product's only legacy row when the product has exactly one variant, never a
 *   multi-variant legacy row (R7). `null` ⇒ the caller creates the exact row (or refuses).
 * - Legacy internal callers (seed, orders, checkout): the unchanged Plan 2B-1 `resolveStockRow` rule.
 */
export async function loadWritableRow(
  items: InventoryItemRepository,
  target: WriteTarget,
  tx: unknown,
): Promise<InventoryItem | null> {
  if (target.productHasSingleVariant !== undefined && target.variantId !== undefined) {
    const rows = (await items.findByProduct(target.productId, target.tenantId, tx)).filter(
      (row) => row.warehouseId.value === target.warehouseId,
    );
    return writableRow(rows, {
      variantId: target.variantId,
      productHasSingleVariant: target.productHasSingleVariant,
    });
  }
  return items.findByProductAndWarehouse(
    target.productId,
    target.warehouseId,
    target.tenantId,
    tx,
    target.variantId,
  );
}

/** The history row of one stock leg, taken from the item AFTER the mutation. */
export function historyEntryFor(args: {
  readonly id: string;
  readonly tenantId: string;
  readonly item: InventoryItem;
  readonly requestedVariantId: string | undefined;
  readonly kind: StockAdjustmentKind;
  readonly reason: StockAdjustmentReason;
  readonly delta: number;
  readonly actorId: string;
  readonly note: string | null;
}): InventoryAdjustmentAppend {
  const { item } = args;
  return {
    id: args.id,
    tenantId: args.tenantId,
    itemId: item.id.toString(),
    productRef: item.product.value,
    // the variant the edit TARGETED, even when it went through a legacy one-variant row (R7)
    variantRef: args.requestedVariantId ?? item.variantRef,
    warehouseId: item.warehouseId.value,
    kind: args.kind,
    reason: args.reason,
    delta: args.delta,
    onHandAfter: item.stockLevel.onHand,
    reservedAfter: item.stockLevel.reserved,
    actorId: args.actorId,
    note: args.note,
  };
}
