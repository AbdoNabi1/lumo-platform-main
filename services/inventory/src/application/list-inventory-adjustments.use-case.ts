import type { UseCase } from "@platform/application";
import { buildPaginatedPage, normalizePageSize } from "@platform/repository";
import { err, ok, type Paginated, type Result } from "@platform/types";
import { ValidationError, type DomainError } from "@platform/utils";
import type { InventoryAdjustmentLog } from "../domain/inventory-adjustment-log";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import type { InventoryAdjustmentEntry } from "../domain/stock-adjustment";
import { resolveProductLevels, type StockLevelRecord } from "../domain/stock-level-resolution";
import { decodeHistoryCursor, encodeHistoryCursor } from "./history-cursor";

export interface ListInventoryAdjustmentsInput {
  readonly tenantId: string;
  readonly productId?: string;
  readonly variantId?: string;
  readonly warehouseId?: string;
  /**
   * Set by the ADMIN FACADE (never by a request): the product's only variant id when the full current variant set has
   * exactly one variant, else null. It lets a one-variant drawer also show earlier null-variant entries of that
   * product's legacy items. Never accepted from a client.
   */
  readonly soleVariantId?: string | null;
  /**
   * Opt-in (`includeOrderShipments=true` on the route): also list the system `order_shipment` rows. Absent/false →
   * the kind is excluded in the query, before pagination, so older clients never see it.
   */
  readonly includeOrderShipments?: boolean;
  /**
   * Opt-in (`includeOrderReturns=true` on the route), INDEPENDENT of `includeOrderShipments`: also list the system
   * `order_return` rows (stock restocked by an accepted return, with the staff actor). Absent/false → the kind is
   * excluded in the query, before pagination. Never implied by `includeOrderShipments`.
   */
  readonly includeOrderReturns?: boolean;
  /** Opt-in (`includeOrderRefunds=true` on the route), independent of the other two: the `order_refund` rows. */
  readonly includeOrderRefunds?: boolean;
  /** Default 50, clamped 1..100. */
  readonly first?: number;
  /** History cursor (`history-cursor.ts`); anything else → `ValidationError` field `after` (422). */
  readonly after?: string;
}

export interface ListInventoryAdjustmentsDeps {
  readonly adjustments: InventoryAdjustmentLog;
  readonly items: InventoryItemRepository;
}

function blank(value: string | undefined): boolean {
  return value !== undefined && value.trim().length === 0;
}

/**
 * Wave 3a-2 T3-B: the staff stock history, newest first (`created_at desc, id desc`, keyset). `variantId` needs a
 * `productId`. With `soleVariantId === variantId` the product's legacy null-variant items that map to that sole variant
 * under the shared read rule are matched by PHYSICAL item id — null rows of other items are never included, and a
 * multi-variant product's null history is never allocated to a variant.
 */
export class ListInventoryAdjustments implements UseCase<
  ListInventoryAdjustmentsInput,
  Paginated<InventoryAdjustmentEntry>,
  DomainError
> {
  private readonly deps: ListInventoryAdjustmentsDeps;

  constructor(deps: ListInventoryAdjustmentsDeps) {
    this.deps = deps;
  }

  async execute(
    input: ListInventoryAdjustmentsInput,
  ): Promise<Result<Paginated<InventoryAdjustmentEntry>, DomainError>> {
    const issues: { field: string; message: string }[] = [];
    if (blank(input.productId)) issues.push({ field: "productId", message: "must not be empty" });
    if (blank(input.variantId)) issues.push({ field: "variantId", message: "must not be empty" });
    if (blank(input.warehouseId)) {
      issues.push({ field: "warehouseId", message: "must not be empty" });
    }
    if (input.variantId !== undefined && input.productId === undefined) {
      issues.push({ field: "productId", message: "is required with variantId" });
    }
    if (issues.length > 0) return err(new ValidationError("Invalid history filter", issues));

    let after;
    if (input.after !== undefined) {
      const decoded = decodeHistoryCursor(input.after);
      if (!decoded.ok) return err(decoded.error);
      after = decoded.value;
    }
    const first = normalizePageSize(input.first);

    const legacyItemIds = await this.legacyItemIdsOf(input);
    const rows = await this.deps.adjustments.list(
      {
        first,
        ...(input.productId !== undefined ? { productId: input.productId } : {}),
        ...(input.variantId !== undefined ? { variantId: input.variantId } : {}),
        ...(input.warehouseId !== undefined ? { warehouseId: input.warehouseId } : {}),
        ...(input.includeOrderShipments === true ? { includeOrderShipments: true } : {}),
        ...(input.includeOrderReturns === true ? { includeOrderReturns: true } : {}),
        ...(input.includeOrderRefunds === true ? { includeOrderRefunds: true } : {}),
        ...(legacyItemIds.length > 0 ? { legacyItemIds } : {}),
        ...(after !== undefined ? { after } : {}),
      },
      input.tenantId,
    );
    return ok(buildPaginatedPage(rows, first, (entry) => encodeHistoryCursor(entry)));
  }

  /** Physical ids of the legacy rows that map to the sole variant (`source: "legacy"`), else none. */
  private async legacyItemIdsOf(input: ListInventoryAdjustmentsInput): Promise<readonly string[]> {
    const { productId, variantId, soleVariantId } = input;
    if (
      productId === undefined ||
      variantId === undefined ||
      soleVariantId === undefined ||
      soleVariantId === null ||
      soleVariantId !== variantId
    ) {
      return [];
    }
    const items = await this.deps.items.findByProduct(productId, input.tenantId);
    const records: StockLevelRecord[] = items.map((item) => ({
      itemId: item.id.toString(),
      productId,
      variantId: item.variantRef,
      warehouseId: item.warehouseId.value,
      onHand: item.stockLevel.onHand,
      reserved: item.stockLevel.reserved,
    }));
    const resolution = resolveProductLevels({
      productId,
      variants: [{ id: variantId, tracksInventory: true }],
      records,
    });
    return (resolution.byVariant.get(variantId) ?? [])
      .filter((level) => level.source === "legacy")
      .map((level) => level.itemId);
  }
}
