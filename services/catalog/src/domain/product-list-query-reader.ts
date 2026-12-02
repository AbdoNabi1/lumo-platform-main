import type { Paginated } from "@platform/types";
import type { Product } from "./product";
import type { PublishStateValue } from "./value-objects/publish-state";

/** `created_desc` = newest first (ids are time-ordered, D-022), `created_asc` = oldest first. */
export type ProductListSort = "created_desc" | "created_asc";

export interface ProductListFilter {
  /** Same case-insensitive name/sku/slug OR as `search`. */
  readonly query?: string;
  readonly status?: PublishStateValue;
  /** A brand id (UUID). */
  readonly brandId?: string;
  /** Case-insensitive equality on the product type. */
  readonly productType?: string;
  /** Exact tag (`tags has`). */
  readonly tag?: string;
  readonly sort: ProductListSort;
}

/**
 * Wave 3a-2 T4: the Products page's filtered, explicitly sorted listing. A separate port (like
 * {@link ProductBatchReader}) so the many `ProductRepository` fakes need no new method, and the default
 * `list`/`search` (public catalog, pickers) stay exactly as they were.
 */
export interface ProductListQueryReader {
  /**
   * `created_desc`: `id < after`, ORDER BY id DESC; `created_asc`: `id > after`, ORDER BY id ASC. `after` is the last
   * emitted product UUID — NOT a history cursor. Always `tenantId` and `deletedAt: null` (every status, archived
   * included, unless `status` narrows it). A valid UUID that matches no row is simply a boundary.
   */
  listFiltered(
    filter: ProductListFilter,
    page: { readonly first?: number; readonly after?: string },
    tenantId: string,
    tx?: unknown,
  ): Promise<Paginated<Product>>;
}
