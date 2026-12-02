import type { CatalogVariantEntry, ProductController } from "@platform/catalog";
import type { StockVariantEntry, StockVariantQuery, StockVariantSource } from "@platform/inventory";
import type { Paginated } from "@platform/types";
import { ValidationError, type ErrorEnvelope } from "@platform/utils";

/**
 * Production `StockVariantSource` (T3-C): inventory's ONLY view of the catalog, backed by `ProductController
 * .listVariants`. It maps the catalog entry to inventory's shape (the variant title is the selection values joined
 * " / ", the image candidates are the variant's own media first, then the product's, in order). A catalog refusal is
 * rethrown as the same domain error, never swallowed. Read-only.
 */
export class CatalogStockVariantSource implements StockVariantSource {
  private readonly products: Pick<ProductController, "listVariants">;

  constructor(products: Pick<ProductController, "listVariants">) {
    this.products = products;
  }

  async listVariants(
    query: StockVariantQuery,
    tenantId: string,
  ): Promise<Paginated<StockVariantEntry>> {
    const response = await this.products.listVariants({
      tenantId,
      first: query.first,
      ...(query.query !== undefined ? { query: query.query } : {}),
      ...(query.tracked !== undefined ? { tracked: query.tracked } : {}),
      ...(query.after !== undefined ? { after: query.after } : {}),
    });
    if (response.status === 422) {
      const envelope = response.body as ErrorEnvelope;
      throw new ValidationError(envelope.message, envelope.fields);
    }
    if (response.status !== 200) {
      throw new Error(`Variant listing failed with status ${response.status}`);
    }
    const page = response.body as Paginated<CatalogVariantEntry>;
    return {
      items: page.items.map(toStockVariantEntry),
      pageInfo: page.pageInfo,
    };
  }
}

function toStockVariantEntry(entry: CatalogVariantEntry): StockVariantEntry {
  const values = entry.selection === null ? [] : Object.values(entry.selection);
  return {
    productId: entry.productId,
    variantId: entry.variantId,
    productTitle: entry.productName,
    variantTitle: values.length === 0 ? null : values.join(" / "),
    sku: entry.sku,
    barcode: entry.barcode,
    tracksInventory: entry.tracksInventory,
    inventoryPolicy: entry.inventoryPolicy,
    productStatus: entry.productStatus,
    imageAssetCandidates: [
      ...(entry.variantMediaRef === null ? [] : [entry.variantMediaRef]),
      ...entry.productMediaRefs,
    ],
    productVariants: entry.productVariants,
  };
}
