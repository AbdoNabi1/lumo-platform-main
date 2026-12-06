import type { UseCase } from "@platform/application";
import { err, ok, type Result } from "@platform/types";
import { ValidationError, type DomainError } from "@platform/utils";
import type { StockLevelReader } from "../domain/stock-level-reader";
import { resolveProductLevels, type StockLevelRecord } from "../domain/stock-level-resolution";
import type { WarehouseRepository } from "../domain/warehouse-repository";
import type { StockVariantRef } from "./ports/stock-variant-source";

/** The most products one summary call accepts (one Products page). */
export const SUMMARIZE_PRODUCTS_MAX = 100;

/** Same cap as the stock-levels read's location listing. */
const LOCATION_CAP = 100;

export interface SummarizeProductStockInput {
  readonly tenantId: string;
  /** ≤ 100, taken from the page's `Product` aggregates by the route (the FULL current variant set of each). */
  readonly products: readonly {
    readonly productId: string;
    readonly variants: readonly StockVariantRef[];
  }[];
}

export interface ProductStockSummary {
  readonly productId: string;
  readonly trackedVariantCount: number;
  /** Σ available over ACTIVE locations of the tracked variants' resolved levels; `null` when none is tracked. */
  readonly stockAvailable: number | null;
}

export interface SummarizeProductStockDeps {
  readonly levels: StockLevelReader;
  readonly warehouses: WarehouseRepository;
}

/**
 * Wave 3a-2 T4-B: the Products page's stock column. ONE batched stock read and ONE location list per call, then per
 * product the shared read rule (`resolveProductLevels`): exact rows first, a legacy null row counts for the sole
 * variant of a one-variant product, unassigned rows and untracked variants never count, inactive locations are not
 * summed (plan D1).
 */
export class SummarizeProductStock implements UseCase<
  SummarizeProductStockInput,
  readonly ProductStockSummary[],
  DomainError
> {
  private readonly deps: SummarizeProductStockDeps;

  constructor(deps: SummarizeProductStockDeps) {
    this.deps = deps;
  }

  async execute(
    input: SummarizeProductStockInput,
  ): Promise<Result<readonly ProductStockSummary[], DomainError>> {
    if (input.products.length > SUMMARIZE_PRODUCTS_MAX) {
      return err(
        new ValidationError("Too many products", [
          { field: "products", message: `at most ${SUMMARIZE_PRODUCTS_MAX} products per call` },
        ]),
      );
    }
    if (input.products.length === 0) return ok([]);
    const { tenantId } = input;

    const productIds = [...new Set(input.products.map((product) => product.productId))];
    const [warehousePage, records] = await Promise.all([
      this.deps.warehouses.list({ first: LOCATION_CAP }, tenantId),
      this.deps.levels.findLevels({ productIds }, tenantId),
    ]);
    const activeLocations = new Set(
      warehousePage.items.filter((warehouse) => warehouse.active).map((w) => w.id.toString()),
    );

    const recordsByProduct = new Map<string, StockLevelRecord[]>();
    for (const record of records) {
      const bucket = recordsByProduct.get(record.productId);
      if (bucket === undefined) recordsByProduct.set(record.productId, [record]);
      else bucket.push(record);
    }

    const summaries = input.products.map((product): ProductStockSummary => {
      const tracked = product.variants.filter((variant) => variant.tracksInventory);
      if (tracked.length === 0) {
        return { productId: product.productId, trackedVariantCount: 0, stockAvailable: null };
      }
      const resolution = resolveProductLevels({
        productId: product.productId,
        variants: product.variants,
        records: recordsByProduct.get(product.productId) ?? [],
      });
      let stockAvailable = 0;
      for (const variant of tracked) {
        for (const level of resolution.byVariant.get(variant.id) ?? []) {
          if (activeLocations.has(level.warehouseId)) stockAvailable += level.available;
        }
      }
      return {
        productId: product.productId,
        trackedVariantCount: tracked.length,
        stockAvailable,
      };
    });
    return ok(summaries);
  }
}
