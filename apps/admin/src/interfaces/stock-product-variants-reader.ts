import type { StockVariantRef } from "@platform/inventory";

/**
 * Admin-owned private READ port (wave 3a-2, plan-review-3 R6): the product's FULL current variant set. Used only by
 * the history read to decide whether a product has exactly one variant (so earlier null-variant history of its legacy
 * items may be shown under that variant). It is not a write validator and not a products-permission facade: it needs no
 * active warehouse and no tracked variant, and it never writes.
 */
export interface StockProductVariantsReader {
  /** `null` when the product is missing, deleted or another tenant's; other failures propagate (never fabricated). */
  find(tenantId: string, productId: string): Promise<readonly StockVariantRef[] | null>;
}
