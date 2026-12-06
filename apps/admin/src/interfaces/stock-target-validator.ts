/** What a staff stock write names (product/variant/location), straight from the posted body. */
export interface StockTargetInput {
  readonly productId: string;
  readonly variantId?: string;
  readonly warehouseId: string;
}

/** The validated target an admin stock write acts on. */
export interface StockTarget {
  /** The EFFECTIVE variant: the named one, or the product's only variant. */
  readonly variantId: string;
  /** `product.variants.length === 1`; selects the full-product row rule (R7) in the use cases. */
  readonly productHasSingleVariant: boolean;
  readonly productId: string;
  readonly warehouseId: string;
}

/**
 * Admin-owned private port (A2.4, C2): proves a staff stock write names real, writable things BEFORE any stock is
 * touched. It only reads and only throws — NEVER writes.
 */
export interface StockTargetValidator {
  /**
   * Throws `NotFoundError` (404) for an unknown/foreign/deleted product, a variant not on that product, and an
   * unknown/foreign/INACTIVE warehouse; `BusinessRuleError` (409) when the targeted variant is untracked; and
   * `ValidationError` (422, field `variantId`) when `variantId` is omitted on a multi-variant product (C3).
   */
  assertWritable(tenantId: string, target: StockTargetInput): Promise<StockTarget>;
}
