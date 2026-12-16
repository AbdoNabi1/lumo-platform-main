import {
  getCollectionBySlug,
  getCollectionProducts,
  getInventoryAll,
  getProductBySlug,
  searchProducts,
  type CollectionSummary,
  type CursorPageInfo,
  type ProductSummary,
  type ProductVariantSummary,
} from "./runtime-api";

/** The collection page's own per-page size (T5.20) — a real page, not an attempt to fit everything on one request. */
export const COLLECTION_PRODUCTS_PAGE_SIZE = 24;

/**
 * Storefront-facing catalog resolution. Every public list route in `runtime-api.ts` returns
 * every row regardless of publish state (`ListProducts`/`ListCollections`/`ListPrices` filter
 * only soft-deleted rows — confirmed by reading `services/catalog`/`services/pricing`'s
 * in-memory repositories) — so "published" is enforced here, once, rather than trusted from
 * the wire. No product/collection this module resolves as `"ok"` can be a draft, a scheduled
 * item, or an archived one (an unlisted product resolves only by slug — see `resolveProductBySlug`).
 */

export type PublishedProduct = Omit<ProductSummary, "status"> & { readonly status: "published" };
/** Plan 2C-1: a product a shopper may open by its link and buy — published, or unlisted (never listed). */
export type SellableProduct = Omit<ProductSummary, "status"> & {
  readonly status: "published" | "unlisted";
};
export type PublishedCollection = Omit<CollectionSummary, "status"> & {
  readonly status: "published";
};

function isPublishedProduct(product: ProductSummary): product is PublishedProduct {
  return product.status === "published";
}

function isSellableProduct(product: ProductSummary): product is SellableProduct {
  return product.status === "published" || product.status === "unlisted";
}

function isPublishedCollection(collection: CollectionSummary): collection is PublishedCollection {
  return collection.status === "published";
}

export type ProductLookupResult =
  | { readonly status: "ok"; readonly product: SellableProduct }
  | { readonly status: "not-found" }
  | { readonly status: "error" };

export type ProductListResult =
  | { readonly status: "ok"; readonly products: readonly PublishedProduct[] }
  | { readonly status: "error" };

export type CollectionLookupResult =
  | {
      readonly status: "ok";
      readonly collection: PublishedCollection;
      readonly products: readonly PublishedProduct[];
      /** Whether more member products exist beyond this page, and the cursor to fetch them (T5.20). */
      readonly pageInfo: CursorPageInfo;
    }
  | { readonly status: "not-found" }
  | { readonly status: "error" };

/**
 * Published products matching a substring search `query` (T5.15). Same "published" trust
 * boundary as the section data reads: `searchProducts` hits `GET /public/products`
 * and returns every status, so a draft/scheduled/archived product must never leak into
 * search results just because its name matched.
 */
export async function searchPublishedProducts(query: string): Promise<ProductListResult> {
  const products = await searchProducts(query);
  if (products === null) return { status: "error" };
  return { status: "ok", products: products.filter(isPublishedProduct) };
}

/**
 * Resolves one product by slug via the public by-slug route. A published OR unlisted product
 * resolves (unlisted = reachable by its link, Plan 2C-1); anything else resolves to `"not-found"`,
 * matching what a shopper should see: it isn't for sale. Lists and search keep `isPublishedProduct`,
 * so an unlisted product never appears there.
 */
export async function resolveProductBySlug(slug: string): Promise<ProductLookupResult> {
  const product = await getProductBySlug(slug);
  if (product === null) return { status: "not-found" };
  if (!isSellableProduct(product)) return { status: "not-found" };
  return { status: "ok", product };
}

/**
 * Resolves one collection by slug via the public by-slug route, plus ONE page of its published
 * member products in curated order, via the dedicated paginated route
 * (`GET /public/collections/:slug/products`, T5.20). `after` forwards the caller's cursor
 * (`result.pageInfo.endCursor` from a previous call) to fetch the next page.
 *
 * Replaces the former approach of fetching the collection plus the whole catalog's first 100
 * products and intersecting client-side, which silently dropped any member beyond that first
 * page. The collection lookup runs first (not in parallel with the products page): the products
 * route itself 404s for a missing/unpublished collection, so probing it before knowing the
 * collection's own status would conflate "collection genuinely not found" with "the Runtime API
 * call failed" — both currently surface as `null` from the fetch helpers.
 */
export async function resolveCollectionBySlug(
  slug: string,
  after?: string,
): Promise<CollectionLookupResult> {
  const collection = await getCollectionBySlug(slug);
  if (collection === null || !isPublishedCollection(collection)) return { status: "not-found" };

  const page = await getCollectionProducts(slug, COLLECTION_PRODUCTS_PAGE_SIZE, after);
  if (page === null) return { status: "error" };

  const products = page.items.filter(isPublishedProduct);
  return { status: "ok", collection, products, pageInfo: page.pageInfo };
}

export type PriceResolution =
  | {
      readonly status: "ok";
      readonly amountMinor: number;
      readonly currency: string;
      /** The struck-through "was" price of the lowest-priced variant; null when it has none. */
      readonly compareAtMinor: number | null;
      /** True when the variants are not all priced alike, so the display reads "From …". */
      readonly varies: boolean;
    }
  | { readonly status: "unavailable" }
  /** Variants in two currencies — the backend forbids this since Plan 2C-1, so it is a data fault. */
  | { readonly status: "ambiguous" };

/**
 * Plan 2C-1 (closes G-94, storefront half): the displayed price comes from the product's own
 * variants — the same source the cart charges — never from the Pricing screen. Several prices show
 * the lowest as "from"; compare-at is shown only when it belongs to that lowest-priced variant.
 */
export function priceOf(product: Pick<ProductSummary, "variants">): PriceResolution {
  const [first] = product.variants;
  if (first === undefined) return { status: "unavailable" };
  if (product.variants.some((v: ProductVariantSummary) => v.currency !== first.currency)) {
    return { status: "ambiguous" };
  }
  const lowest = product.variants.reduce((min: ProductVariantSummary, v: ProductVariantSummary) =>
    v.priceAmountMinor < min.priceAmountMinor ? v : min,
  );
  return {
    status: "ok",
    amountMinor: lowest.priceAmountMinor,
    currency: lowest.currency,
    compareAtMinor: lowest.compareAtAmountMinor,
    varies: product.variants.some(
      (v: ProductVariantSummary) => v.priceAmountMinor !== lowest.priceAmountMinor,
    ),
  };
}

export type AvailabilityResolution =
  { readonly status: "ok"; readonly available: number } | { readonly status: "unknown" };

/** One stock row as the public inventory route returns it (Plan 2B-1 added `variantId`). */
interface AvailabilityRow {
  readonly productId: string;
  readonly variantId: string | null;
  readonly warehouseId: string;
  readonly warehouseActive?: boolean;
  readonly available: number;
}

/** Stock is resolved per warehouse, then the best eligible location is used. */
export class AvailabilityBook {
  private readonly byProduct = new Map<string, AvailabilityRow[]>();

  private constructor(items: readonly AvailabilityRow[]) {
    for (const item of items) {
      const rows = this.byProduct.get(item.productId);
      if (rows === undefined) this.byProduct.set(item.productId, [item]);
      else rows.push(item);
    }
  }

  static async load(): Promise<AvailabilityBook | null> {
    const items = await getInventoryAll();
    if (items === null) return null;
    return new AvailabilityBook(items);
  }

  /** Match the inventory service's exact-or-sole rule at each active location. */
  private bestRow(productId: string, variantId?: string): AvailabilityRow | undefined {
    const warehouses = new Map<string, AvailabilityRow[]>();
    for (const row of this.byProduct.get(productId) ?? []) {
      if (row.warehouseActive === false) continue;
      const rows = warehouses.get(row.warehouseId) ?? [];
      rows.push(row);
      warehouses.set(row.warehouseId, rows);
    }
    let best: AvailabilityRow | undefined;
    for (const rows of warehouses.values()) {
      const exact =
        variantId === undefined ? undefined : rows.find((row) => row.variantId === variantId);
      const only = rows.length === 1 ? rows[0] : undefined;
      const selected =
        exact ?? (variantId === undefined || only?.variantId === null ? only : undefined);
      if (selected !== undefined && (best === undefined || selected.available > best.available))
        best = selected;
    }
    return best;
  }

  resolve(productId: string, variantId?: string): AvailabilityResolution {
    if (!this.byProduct.has(productId)) return { status: "unknown" };
    return { status: "ok", available: this.bestRow(productId, variantId)?.available ?? 0 };
  }

  /** Sum distinct variant contributions; a shared legacy row is counted once. */
  resolveProduct(product: Pick<ProductSummary, "id" | "variants">): AvailabilityResolution {
    if (product.variants.some((variant) => variant.sellableWhenOutOfStock)) {
      return { status: "ok", available: Number.POSITIVE_INFINITY };
    }
    if (!this.byProduct.has(product.id)) return { status: "unknown" };
    if (product.variants.length === 0) return this.resolve(product.id);
    const rows = new Set(product.variants.map((variant) => this.bestRow(product.id, variant.id)));
    let available = 0;
    for (const row of rows) if (row !== undefined) available += row.available;
    return { status: "ok", available };
  }
}
