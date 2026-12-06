import type { Product, ProductController } from "@platform/catalog";
import type { WarehouseRepository } from "@platform/inventory";
import { BusinessRuleError, NotFoundError, ValidationError } from "@platform/utils";
import type {
  StockTarget,
  StockTargetInput,
  StockTargetValidator,
} from "../../interfaces/stock-target-validator";

/** A non-UUID id on a `@db.Uuid` column surfaces from Prisma as P2023; to the staff member that is simply "not found". */
function isInvalidIdError(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2023"
  );
}

/**
 * Production `StockTargetValidator` (A2.4): the catalog says which product/variants exist and which variant is
 * tracked; the warehouse registry says which location exists and is active. Modelled on
 * `InventoryValidationAdapter`. Read-only by construction — it only calls `get`/`findById`.
 */
export class CatalogStockTargetValidator implements StockTargetValidator {
  private readonly products: Pick<ProductController, "get">;
  private readonly warehouses: Pick<WarehouseRepository, "findById">;

  constructor(
    products: Pick<ProductController, "get">,
    warehouses: Pick<WarehouseRepository, "findById">,
  ) {
    this.products = products;
    this.warehouses = warehouses;
  }

  async assertWritable(tenantId: string, target: StockTargetInput): Promise<StockTarget> {
    let response;
    try {
      response = await this.products.get({ tenantId, productId: target.productId });
    } catch (error) {
      if (isInvalidIdError(error)) throw new NotFoundError("Product not found");
      throw error;
    }
    if (response.status === 404) throw new NotFoundError("Product not found");
    if (response.status !== 200) {
      throw new Error(`Product lookup failed with status ${response.status}`);
    }
    const product = response.body as Product;
    if (product.deleted) throw new NotFoundError("Product not found");

    const variants = product.variants;
    let variant: Product["variants"][number] | undefined;
    if (target.variantId !== undefined) {
      variant = variants.find((candidate) => candidate.id.toString() === target.variantId);
      if (variant === undefined) throw new NotFoundError("Variant not found");
    } else if (variants.length === 1) {
      variant = variants[0];
    } else if (variants.length === 0) {
      throw new NotFoundError("Variant not found");
    } else {
      throw new ValidationError("A variant is required", [
        { field: "variantId", message: "this product has several variants: choose one" },
      ]);
    }
    if (variant === undefined) throw new NotFoundError("Variant not found");

    let warehouse;
    try {
      warehouse = await this.warehouses.findById(target.warehouseId, tenantId);
    } catch (error) {
      if (isInvalidIdError(error)) throw new NotFoundError("Warehouse not found");
      throw error;
    }
    if (warehouse === null || !warehouse.active) throw new NotFoundError("Warehouse not found");

    if (!variant.attributes.tracksInventory) {
      throw new BusinessRuleError("This variant does not track inventory");
    }

    return {
      productId: target.productId,
      variantId: variant.id.toString(),
      productHasSingleVariant: variants.length === 1,
      warehouseId: target.warehouseId,
    };
  }
}
