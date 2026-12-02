import type { Paginated } from "@platform/types";
import type { PublishStateValue } from "./value-objects/publish-state";

/** One variant row for the stock (Inventory) page, with the product facts it needs and its siblings' identity. */
export interface CatalogVariantEntry {
  readonly productId: string;
  readonly variantId: string;
  readonly productName: string;
  readonly selection: Readonly<Record<string, string>> | null;
  readonly sku: string;
  readonly barcode: string | null;
  readonly tracksInventory: boolean;
  readonly inventoryPolicy: "deny" | "continue";
  readonly productStatus: PublishStateValue;
  readonly variantMediaRef: string | null;
  readonly productMediaRefs: readonly string[];
  /** The product's FULL variant set (identity + tracking), id ASC — never only the variants that matched `query`. */
  readonly productVariants: readonly {
    readonly id: string;
    readonly tracksInventory: boolean;
  }[];
}

export interface VariantListQuery {
  /** Case-insensitive substring over product name, variant sku and variant barcode. */
  readonly query?: string;
  /** `true` → tracked variants only, `false` → untracked only, absent → both. */
  readonly tracked?: boolean;
  /** Keyset boundary: the last emitted VARIANT id (UUID). */
  readonly after?: string;
  readonly first: number;
}

/**
 * Wave 3a-2 T3-A: a flat, tenant-scoped, variant-id-ASC keyset page of variants joined with their product. A separate
 * port (like {@link ProductBatchReader}) so the many `ProductRepository` fakes need no new method. Deleted products'
 * variants never appear.
 */
export interface VariantListReader {
  /** Returns up to `first` rows plus `pageInfo`; `endCursor` = the last emitted variant id. */
  listVariants(
    query: VariantListQuery,
    tenantId: string,
    tx?: unknown,
  ): Promise<Paginated<CatalogVariantEntry>>;
}
