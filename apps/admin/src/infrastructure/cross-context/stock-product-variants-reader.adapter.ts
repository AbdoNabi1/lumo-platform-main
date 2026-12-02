import type { Product, ProductController } from "@platform/catalog";
import type { StockVariantRef } from "@platform/inventory";
import type { StockProductVariantsReader } from "../../interfaces/stock-product-variants-reader";

/** A non-UUID id on a `@db.Uuid` column surfaces from Prisma as P2023; to the staff member that is simply "not found". */
function isInvalidIdError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2023"
  );
}

/**
 * Production `StockProductVariantsReader` (R6): reads `products.get({tenantId, productId})` and projects the full
 * current variant set on 200. A missing/deleted/foreign product is `null`; any other failure propagates instead of
 * fabricating a single variant. Read-only by construction.
 */
export class CatalogStockProductVariantsReader implements StockProductVariantsReader {
  private readonly products: Pick<ProductController, "get">;

  constructor(products: Pick<ProductController, "get">) {
    this.products = products;
  }

  async find(tenantId: string, productId: string): Promise<readonly StockVariantRef[] | null> {
    let response;
    try {
      response = await this.products.get({ tenantId, productId });
    } catch (error) {
      if (isInvalidIdError(error)) return null;
      throw error;
    }
    if (response.status === 404) return null;
    if (response.status !== 200) {
      throw new Error(`Product lookup failed with status ${response.status}`);
    }
    const product = response.body as Product;
    if (product.deleted) return null;
    return product.variants.map((variant) => ({
      id: variant.id.toString(),
      tracksInventory: variant.attributes.tracksInventory,
    }));
  }
}
