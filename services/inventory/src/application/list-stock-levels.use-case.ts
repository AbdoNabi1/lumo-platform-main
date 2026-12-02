import type { UseCase } from "@platform/application";
import { normalizePageSize } from "@platform/repository";
import { err, ok, type Result } from "@platform/types";
import { NotFoundError, ValidationError, type DomainError } from "@platform/utils";
import type { StockLevelReader } from "../domain/stock-level-reader";
import {
  resolveProductLevels,
  type ResolvedLevel,
  type StockLevelRecord,
  type UnassignedLevel,
} from "../domain/stock-level-resolution";
import type { WarehouseRepository } from "../domain/warehouse-repository";
import type { StockProductStatus, StockVariantSource } from "./ports/stock-variant-source";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Same cap as the admin inventory-validation adapter's location listing. */
const LOCATION_CAP = 100;

export interface ListStockLevelsInput {
  readonly tenantId: string;
  readonly query?: string;
  readonly warehouseId?: string;
  readonly tracked?: boolean;
  /** Default 50, clamped 1..100. */
  readonly first?: number;
  /** A variant UUID (keyset); anything else → `ValidationError` field `after` (422). */
  readonly after?: string;
}

export interface StockLevelCell {
  readonly itemId: string;
  readonly warehouseId: string;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}

export interface StockTotals {
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}

export interface VariantStockRow {
  readonly productId: string;
  readonly variantId: string;
  readonly productTitle: string;
  readonly variantTitle: string | null;
  readonly sku: string;
  readonly imageAssetCandidates: readonly string[];
  readonly tracksInventory: boolean;
  readonly inventoryPolicy: "deny" | "continue";
  readonly productStatus: StockProductStatus;
  /**
   * In-scope locations that HAVE a row (exact, or the sole-variant legacy row). A tracked variant with no cell at the
   * chosen location is shown as editable 0 by the UI. Untracked ⇒ [].
   */
  readonly levels: readonly StockLevelCell[];
  /** Σ over in-scope ACTIVE locations; `null` when untracked. Unassigned rows are never added (R7). */
  readonly totals: StockTotals | null;
}

export type UnassignedStockLevel = UnassignedLevel;

export interface StockLocation {
  readonly id: string;
  readonly name: string;
  readonly status: "active" | "inactive";
}

export interface ListStockLevelsOutput {
  readonly items: readonly VariantStockRow[];
  /**
   * Legacy/orphan rows of every product that has ≥1 variant row on THIS page, independent of which variants matched
   * `query`; read-only; each physical item appears once per page (C13).
   */
  readonly unassignedLevels: readonly UnassignedStockLevel[];
  /** ALL the tenant's locations (≤ 100). */
  readonly locations: readonly StockLocation[];
  /** `endCursor` = the last emitted variant UUID. */
  readonly pageInfo: { readonly hasNextPage: boolean; readonly endCursor: string | null };
}

export interface ListStockLevelsDeps {
  readonly levels: StockLevelReader;
  readonly warehouses: WarehouseRepository;
  readonly variants: StockVariantSource;
}

function toCell(level: ResolvedLevel): StockLevelCell {
  return {
    itemId: level.itemId,
    warehouseId: level.warehouseId,
    onHand: level.onHand,
    reserved: level.reserved,
    available: level.available,
  };
}

/**
 * Wave 3a-2 T3-B: the Inventory page's read model. ONE variant page from the catalog port → ONE batched stock read
 * → ONE location list → per product the shared read rule (`resolveProductLevels`) over the product's FULL variant
 * set, so a search that matched one of three variants still knows whether the product is single- or multi-variant.
 */
export class ListStockLevels implements UseCase<
  ListStockLevelsInput,
  ListStockLevelsOutput,
  DomainError
> {
  private readonly deps: ListStockLevelsDeps;

  constructor(deps: ListStockLevelsDeps) {
    this.deps = deps;
  }

  async execute(input: ListStockLevelsInput): Promise<Result<ListStockLevelsOutput, DomainError>> {
    if (input.after !== undefined && !UUID_PATTERN.test(input.after)) {
      return err(
        new ValidationError("Invalid cursor", [
          { field: "after", message: "must be a variant id" },
        ]),
      );
    }
    if (input.warehouseId !== undefined && input.warehouseId.trim().length === 0) {
      return err(
        new ValidationError("Invalid location", [
          { field: "warehouseId", message: "must not be empty" },
        ]),
      );
    }
    const { tenantId } = input;
    const first = normalizePageSize(input.first);

    const warehousePage = await this.deps.warehouses.list({ first: LOCATION_CAP }, tenantId);
    const locations: StockLocation[] = warehousePage.items.map((warehouse) => ({
      id: warehouse.id.toString(),
      name: warehouse.name,
      status: warehouse.active ? "active" : "inactive",
    }));
    if (input.warehouseId !== undefined && !locations.some((l) => l.id === input.warehouseId)) {
      return err(new NotFoundError("Location not found"));
    }
    const activeLocations = new Set(
      locations.filter((l) => l.status === "active").map((l) => l.id),
    );

    const page = await this.deps.variants.listVariants(
      {
        first,
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.tracked !== undefined ? { tracked: input.tracked } : {}),
        ...(input.after !== undefined ? { after: input.after } : {}),
      },
      tenantId,
    );

    const productIds = [...new Set(page.items.map((entry) => entry.productId))];
    const records: readonly StockLevelRecord[] =
      productIds.length === 0
        ? []
        : await this.deps.levels.findLevels(
            {
              productIds,
              ...(input.warehouseId !== undefined ? { warehouseId: input.warehouseId } : {}),
            },
            tenantId,
          );

    const recordsByProduct = new Map<string, StockLevelRecord[]>();
    for (const record of records) {
      const bucket = recordsByProduct.get(record.productId);
      if (bucket === undefined) recordsByProduct.set(record.productId, [record]);
      else bucket.push(record);
    }
    // the product's full variant set (identical on every entry of the product)
    const variantsByProduct = new Map<string, (typeof page.items)[number]["productVariants"]>();
    for (const entry of page.items) {
      if (!variantsByProduct.has(entry.productId)) {
        variantsByProduct.set(entry.productId, entry.productVariants);
      }
    }
    const resolutions = new Map(
      productIds.map((productId) => [
        productId,
        resolveProductLevels({
          productId,
          variants: variantsByProduct.get(productId) ?? [],
          records: recordsByProduct.get(productId) ?? [],
        }),
      ]),
    );

    const items: VariantStockRow[] = page.items.map((entry) => {
      const resolved = resolutions.get(entry.productId)?.byVariant.get(entry.variantId) ?? [];
      const sorted = [...resolved].sort((a, b) => a.warehouseId.localeCompare(b.warehouseId));
      const levels = entry.tracksInventory ? sorted.map(toCell) : [];
      let totals: StockTotals | null = null;
      if (entry.tracksInventory) {
        totals = { onHand: 0, reserved: 0, available: 0 };
        for (const level of sorted) {
          if (!activeLocations.has(level.warehouseId)) continue;
          totals = {
            onHand: totals.onHand + level.onHand,
            reserved: totals.reserved + level.reserved,
            available: totals.available + level.available,
          };
        }
      }
      return {
        productId: entry.productId,
        variantId: entry.variantId,
        productTitle: entry.productTitle,
        variantTitle: entry.variantTitle,
        sku: entry.sku,
        imageAssetCandidates: entry.imageAssetCandidates,
        tracksInventory: entry.tracksInventory,
        inventoryPolicy: entry.inventoryPolicy,
        productStatus: entry.productStatus,
        levels,
        totals,
      };
    });

    const seenItems = new Set<string>();
    const unassignedLevels: UnassignedStockLevel[] = [];
    for (const productId of productIds) {
      for (const level of resolutions.get(productId)?.unassigned ?? []) {
        if (seenItems.has(level.itemId)) continue;
        seenItems.add(level.itemId);
        unassignedLevels.push(level);
      }
    }

    return ok({
      items,
      unassignedLevels,
      locations,
      pageInfo: page.pageInfo,
    });
  }
}
