import type { Paginated } from "@platform/types";

export type StockProductStatus = "draft" | "scheduled" | "published" | "unlisted" | "archived";

/** Identity + tracking of one variant of a product (the product's FULL set travels on every entry). */
export interface StockVariantRef {
  readonly id: string;
  readonly tracksInventory: boolean;
}

export interface StockVariantEntry {
  readonly productId: string;
  readonly variantId: string;
  readonly productTitle: string;
  /** Selection values joined " / "; null when the product has no options. */
  readonly variantTitle: string | null;
  readonly sku: string;
  readonly barcode: string | null;
  readonly tracksInventory: boolean;
  readonly inventoryPolicy: "deny" | "continue";
  readonly productStatus: StockProductStatus;
  /** Variant's own media first, then the product's, in order: the route resolves the first that exists. */
  readonly imageAssetCandidates: readonly string[];
  /** The product's FULL variant set (identity + tracking), not just the variants that matched `query` (R7). */
  readonly productVariants: readonly StockVariantRef[];
}

export interface StockVariantQuery {
  readonly query?: string;
  readonly tracked?: boolean;
  /** Keyset boundary: the last emitted VARIANT id. */
  readonly after?: string;
  readonly first: number;
}

/**
 * The ONLY catalog knowledge inventory has (no inventory → catalog import; the adapter lives in apps/admin). A flat,
 * variant-id-ASC keyset page of variants with their product facts.
 */
export interface StockVariantSource {
  listVariants(query: StockVariantQuery, tenantId: string): Promise<Paginated<StockVariantEntry>>;
}
