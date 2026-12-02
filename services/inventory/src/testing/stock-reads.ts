import { UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { buildPaginatedPage, normalizePageSize } from "@platform/repository";
import type { Paginated } from "@platform/types";
import { ListInventoryAdjustments } from "../application/list-inventory-adjustments.use-case";
import { ListStockLevels } from "../application/list-stock-levels.use-case";
import type {
  StockProductStatus,
  StockVariantEntry,
  StockVariantQuery,
  StockVariantRef,
  StockVariantSource,
} from "../application/ports/stock-variant-source";
import { Warehouse } from "../domain/warehouse";
import type { WarehouseRepository } from "../domain/warehouse-repository";
import { InMemoryWarehouseRepository } from "../infrastructure/in-memory-warehouse-repository";
import { InventoryEventTranslator } from "../infrastructure/inventory-event-translator";
import { buildStockApp } from "./stock-app";
import { fid, FIXED_NOW, TENANT_A } from "./stock-fixtures";

export interface CatalogVariantFixture {
  readonly id: string;
  readonly sku: string;
  readonly barcode?: string;
  readonly variantTitle?: string | null;
  readonly tracksInventory?: boolean;
}

export interface CatalogProductFixture {
  readonly id: string;
  readonly title: string;
  readonly status?: StockProductStatus;
  readonly variants: readonly CatalogVariantFixture[];
  readonly tenantId?: string;
}

/**
 * In-memory stand-in for the catalog-backed `StockVariantSource`: a flat, variant-id-ASC keyset page with the same
 * search/tracked semantics as the catalog reader, and a call counter for the spy tests.
 */
export class FakeStockVariantSource implements StockVariantSource {
  readonly calls: { query: StockVariantQuery; tenantId: string }[] = [];
  private readonly products: CatalogProductFixture[] = [];

  add(...products: readonly CatalogProductFixture[]): void {
    this.products.push(...products);
  }

  listVariants(query: StockVariantQuery, tenantId: string): Promise<Paginated<StockVariantEntry>> {
    this.calls.push({ query, tenantId });
    const limit = normalizePageSize(query.first);
    const needle = query.query?.toLowerCase();
    const entries: StockVariantEntry[] = [];
    for (const product of this.products) {
      if ((product.tenantId ?? TENANT_A) !== tenantId) continue;
      const productVariants: StockVariantRef[] = product.variants
        .map((v) => ({ id: v.id, tracksInventory: v.tracksInventory ?? true }))
        .sort((a, b) => a.id.localeCompare(b.id));
      for (const variant of product.variants) {
        const tracks = variant.tracksInventory ?? true;
        if (query.after !== undefined && !(variant.id > query.after)) continue;
        if (query.tracked !== undefined && tracks !== query.tracked) continue;
        if (
          needle !== undefined &&
          !(
            product.title.toLowerCase().includes(needle) ||
            variant.sku.toLowerCase().includes(needle) ||
            (variant.barcode ?? "").toLowerCase().includes(needle)
          )
        ) {
          continue;
        }
        entries.push({
          productId: product.id,
          variantId: variant.id,
          productTitle: product.title,
          variantTitle: variant.variantTitle ?? null,
          sku: variant.sku,
          barcode: variant.barcode ?? null,
          tracksInventory: tracks,
          inventoryPolicy: "deny",
          productStatus: product.status ?? "published",
          imageAssetCandidates: [],
          productVariants,
        });
      }
    }
    entries.sort((a, b) => a.variantId.localeCompare(b.variantId));
    return Promise.resolve(
      buildPaginatedPage(entries.slice(0, limit + 1), limit, (entry) => entry.variantId),
    );
  }
}

/** The in-memory stock app plus warehouses, a fake catalog source and the two T3 read use cases, with call spies. */
export function buildReadsApp() {
  const app = buildStockApp();
  let counter = 0;
  const warehouses = new InMemoryWarehouseRepository({
    outbox: new OutboxWriter({
      store: new InMemoryOutboxStore(),
      translator: new InventoryEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock: { now: () => FIXED_NOW },
      producer: "inventory",
    }),
    context: rootEventContext({ generate: () => fid(0x700 + (counter += 1)) }),
  });
  const catalog = new FakeStockVariantSource();

  const spies = { findLevels: 0, warehouseList: 0 };
  const levels = {
    findLevels: (...args: Parameters<typeof app.items.findLevels>) => {
      spies.findLevels += 1;
      return app.items.findLevels(...args);
    },
  };
  const spiedWarehouses: WarehouseRepository = {
    save: (warehouse, tenantId, tx) => warehouses.save(warehouse, tenantId, tx),
    findById: (id, tenantId) => warehouses.findById(id, tenantId),
    findByCode: (code, tenantId) => warehouses.findByCode(code, tenantId),
    list: (page, tenantId) => {
      spies.warehouseList += 1;
      return warehouses.list(page, tenantId);
    },
  };

  async function registerWarehouse(
    id: string,
    name: string,
    options: { readonly active?: boolean; readonly tenantId?: string } = {},
  ): Promise<void> {
    const warehouse = Warehouse.register(
      UniqueEntityId.from(id),
      `code-${id.slice(-3)}`,
      name,
      "evt-reg",
      FIXED_NOW,
    );
    if (options.active === false) warehouse.deactivate("evt-deact", FIXED_NOW);
    await warehouses.save(warehouse, options.tenantId ?? TENANT_A);
  }

  return {
    ...app,
    warehouses,
    catalog,
    spies,
    registerWarehouse,
    listLevels: new ListStockLevels({ levels, warehouses: spiedWarehouses, variants: catalog }),
    listAdjustments: new ListInventoryAdjustments({
      adjustments: app.adjustments,
      items: app.items,
    }),
  };
}

export type ReadsApp = ReturnType<typeof buildReadsApp>;
