import { headers } from "next/headers";
import { SHOP_ID_HEADER } from "./shop-host";
import type { ShippableCountries } from "./checkout-address";
import { parsePublicTrackingSettings, type PublicTrackingSettings } from "./cookie-notice-model";
import {
  parsePublicCheckoutSettings,
  type PublicCheckoutSettings,
} from "./checkout-settings-model";

export const RUNTIME_API_URL = process.env.RUNTIME_API_URL ?? "http://localhost:3080";
const TENANT_ID = process.env.TENANT_DEFAULT_ID ?? "tenant-local";

/**
 * Plan 1A: the shop this request is for. With host routing off (default) it is the one deployment
 * tenant, as before. With it on, the middleware put the resolved shop id on the request; its absence
 * is a wiring bug, so this throws rather than silently serving the default shop.
 */
export async function currentShopId(): Promise<string> {
  if (process.env.STOREFRONT_HOST_ROUTING !== "on") return TENANT_ID;
  const shopId = (await headers()).get(SHOP_ID_HEADER);
  if (shopId === null || shopId === "") {
    throw new Error("storefront: no shop resolved for this request (middleware did not run)");
  }
  return shopId;
}

/** Plan 2C-3: a product picture as the public API serves it — nothing but where it is, how to describe it, and its size. */
export interface ProductImageSummary {
  readonly id: string;
  readonly url: string;
  readonly alt: string | null;
  readonly width: number | null;
  readonly height: number | null;
}

export interface ProductVariantSummary {
  readonly id: string;
  readonly sku: string;
  readonly priceAmountMinor: number;
  readonly currency: string;
  /** Plan 2A: the variant's position in the option matrix (`{ Size: "L" }`); null for a plain variant. */
  readonly selection: Readonly<Record<string, string>> | null;
  /** Plan 2A: human label in the product's option order (`"Red / L"`); null when no selection. */
  readonly title: string | null;
  /** Plan 2C-1: the struck-through "was" price (always above the price); null when unset. */
  readonly compareAtAmountMinor: number | null;
  /** Plan 2B-1: untracked, or keeps selling past zero — the storefront never shows "out of stock" for it. */
  readonly sellableWhenOutOfStock: boolean;
  /** Plan 2C-3: the id (in the product's `media`) to show when this variant is picked; null/absent when it has none. */
  readonly imageId?: string | null;
}

export interface ProductOptionSummary {
  readonly name: string;
  readonly values: readonly string[];
}

export interface ProductSummary {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly slug: string;
  readonly status: string;
  /** Plan 2C-1: PLAIN TEXT — render as text (`whitespace-pre-line`), never as HTML. */
  readonly description: string | null;
  readonly productType: string | null;
  readonly tags: readonly string[];
  /** Plan 2A: the options a shopper picks from, in display order; empty for a single-variant product. */
  readonly options: readonly ProductOptionSummary[];
  readonly variants: readonly ProductVariantSummary[];
  /**
   * Plan 2C-3: the pictures in the merchant's order (first = featured). Optional so a storefront deployed
   * before the runtime still renders; the by-slug read has all of them, list pages the first few.
   */
  readonly media?: readonly ProductImageSummary[];
  readonly featuredImage?: ProductImageSummary | null;
  /** The second picture, for the card hover. */
  readonly hoverImage?: ProductImageSummary | null;
}

export interface CategorySummary {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly parentId: string | null;
}

export interface CollectionSummary {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly status: string;
  readonly productIds: readonly string[];
}

export interface PriceSummary {
  readonly id: string;
  readonly productId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly status: string;
}

export interface InventoryItemSummary {
  readonly id: string;
  readonly productId: string;
  /** Plan 2B-1: the variant this stock belongs to; null on a legacy product-level row. */
  readonly variantId: string | null;
  readonly warehouseId: string;
  /** Absent on older APIs, whose warehouses are treated as active. */
  readonly warehouseActive?: boolean;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}

export interface ProductReviewSummary {
  readonly id: string;
  readonly rating: number;
  readonly bodyText: string;
  readonly assetRefs: readonly string[];
  readonly verifiedPurchase: boolean;
  readonly helpfulCount: number;
  readonly unhelpfulCount: number;
  readonly merchantResponse: string | null;
}

export interface CartItemSummary {
  readonly productId: string;
  /** Plan 2A: the variant this line sells, with its snapshot; all null on a line added before variants. */
  readonly variantId: string | null;
  readonly sku: string | null;
  readonly title: string | null;
  readonly variantTitle: string | null;
  readonly quantity: number;
  readonly unitPriceAmountMinor: number;
  readonly currency: string;
  readonly lineTotalAmountMinor: number;
  readonly metadata?: Readonly<Record<string, unknown>>;
  /** Plan 2C-3: the line's picture; null/absent shows the placeholder. */
  readonly imageUrl?: string | null;
}

export interface CartSummary {
  readonly id: string;
  readonly status: string;
  readonly currency: string;
  readonly isGuest: boolean;
  readonly items: readonly CartItemSummary[];
  readonly subtotalAmountMinor: number;
}

/**
 * Fetches a cursor-paginated PUBLIC list route from the Runtime API for the storefront's server
 * components (Phase 9 hardening). Previously this module authenticated as an admin principal —
 * minting a Hydra `client_credentials` token with `audience: "morbeh-admin"` via a hardcoded dev
 * secret with no environment gate — to call the same admin-guarded routes `apps/admin` itself uses.
 * The storefront is a customer-facing surface; it has no business holding admin credentials, and a
 * hardcoded fallback secret with no gate was a real finding, not a hypothetical one. The Runtime
 * Gateway now exposes these five reads at genuinely public, unauthenticated `/public/*` paths
 * (`apps/admin/src/http/public-catalog-routes.ts`) — no token to mint, no secret to hardcode. Never
 * throws: any failure (the Runtime API down, a non-200 response) is swallowed and `null` is returned
 * so `next dev`/`next build` keep working before anyone has run the infra stack — every page
 * consuming this degrades to a friendly fallback, never a hard error.
 */
/** The routes' own cursor-pagination ceiling (`packages/repository`'s `MAX_PAGE_SIZE`). */
const MAX_PAGE_SIZE = 100;

async function fetchList<T>(
  path: string,
  params?: Readonly<Record<string, string | number>>,
): Promise<readonly T[] | null> {
  try {
    const query =
      params !== undefined
        ? `?${new URLSearchParams(
            Object.entries(params).map(([key, value]) => [key, String(value)]),
          ).toString()}`
        : "";
    const response = await fetch(`${RUNTIME_API_URL}${path}${query}`, {
      headers: { "x-tenant-id": await currentShopId() },
      cache: "no-store",
    });
    if (!response.ok) return null;
    const json = (await response.json()) as { items?: readonly T[] };
    return json.items ?? [];
  } catch {
    return null;
  }
}

export interface CursorPageInfo {
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

export interface CursorPageResult<T> {
  readonly items: readonly T[];
  readonly pageInfo: CursorPageInfo;
}

/**
 * Same fetch/parse/never-throw discipline as `fetchList`, but preserves `pageInfo` instead of
 * discarding it (T5.20) — a caller that needs to know whether more rows exist beyond this page
 * (the collection member-products page, so it can render an honest "next page" link rather than
 * silently truncating past the first page) needs the cursor, not just the items.
 */
async function fetchPage<T>(
  path: string,
  params?: Readonly<Record<string, string | number>>,
): Promise<CursorPageResult<T> | null> {
  try {
    const query =
      params !== undefined
        ? `?${new URLSearchParams(
            Object.entries(params).map(([key, value]) => [key, String(value)]),
          ).toString()}`
        : "";
    const response = await fetch(`${RUNTIME_API_URL}${path}${query}`, {
      headers: { "x-tenant-id": await currentShopId() },
      cache: "no-store",
    });
    if (!response.ok) return null;
    const json = (await response.json()) as {
      items?: readonly T[];
      pageInfo?: CursorPageInfo;
    };
    return {
      items: json.items ?? [],
      pageInfo: json.pageInfo ?? { hasNextPage: false, endCursor: null },
    };
  } catch {
    return null;
  }
}

/** A hung Runtime must not hang the sitemap: each of its reads gives up after this. */
const SHOP_PAGE_TIMEOUT_MS = 3_000;

/**
 * One cursor page of a public list for an EXPLICIT shop (preflight 1): it never reads request
 * headers, so it is safe inside `unstable_cache`, unlike `fetchPage` (whose `currentShopId()` reads
 * them). 3 s timeout (preflight 9). Null for any failure or a body that is not a page.
 */
async function fetchShopPage<T>(
  shopId: string,
  path: string,
  after: string | undefined,
): Promise<CursorPageResult<T> | null> {
  const query = new URLSearchParams({ first: String(MAX_PAGE_SIZE) });
  if (after !== undefined) query.set("after", after);
  try {
    const response = await fetch(`${RUNTIME_API_URL}${path}?${query.toString()}`, {
      headers: { "x-tenant-id": shopId },
      cache: "no-store",
      signal: AbortSignal.timeout(SHOP_PAGE_TIMEOUT_MS),
    });
    if (!response.ok) return null;
    const json = (await response.json()) as { items?: unknown; pageInfo?: unknown } | null;
    if (json === null || typeof json !== "object" || !Array.isArray(json.items)) return null;
    const info = (json.pageInfo ?? {}) as { hasNextPage?: unknown; endCursor?: unknown };
    return {
      items: json.items as readonly T[],
      pageInfo: {
        hasNextPage: info.hasNextPage === true,
        endCursor: typeof info.endCursor === "string" ? info.endCursor : null,
      },
    };
  } catch {
    return null;
  }
}

/** One page (100) of a shop's public products, for the sitemap (`GET /public/products`). */
export function getProductsPage(
  shopId: string,
  after?: string,
): Promise<CursorPageResult<ProductSummary> | null> {
  return fetchShopPage<ProductSummary>(shopId, "/api/v1/public/products", after);
}

/** One page (100) of a shop's public collections, for the sitemap (`GET /public/collections`). */
export function getCollectionsPage(
  shopId: string,
  after?: string,
): Promise<CursorPageResult<CollectionSummary> | null> {
  return fetchShopPage<CollectionSummary>(shopId, "/api/v1/public/collections", after);
}

/**
 * How long a storefront→runtime call may take before it is given up as a network failure (`status: 0`,
 * which every caller already maps to its localized "couldn't reach the service" error). Without a
 * limit a hung runtime left the shopper on "Processing…" for good. Reads give up first (a page can be
 * retried by reloading); writes get longer because the runtime may be placing an order, and a
 * timed-out completion or payment is retried with the SAME `Idempotency-Key` (the client keeps one
 * per attempt), so the transport replays or refuses it while the first is in flight.
 */
const READ_TIMEOUT_MS = 8_000;
const WRITE_TIMEOUT_MS = 15_000;
/** Completing an order and opening its payment: the slowest writes, named so the number is auditable. */
const CHECKOUT_COMPLETE_TIMEOUT_MS = 15_000;
const CHECKOUT_PAYMENT_TIMEOUT_MS = 15_000;

/**
 * Fetches a single-item PUBLIC route. Unlike `fetchList` (which collapses every failure to
 * `null`), this returns the real HTTP status alongside the body — Cart's empty-state (404, no
 * cart yet) and error-state (network/5xx failure) render differently, so the caller needs to
 * tell them apart rather than have both collapse to the same "no data" signal.
 */
async function fetchItem<T>(
  path: string,
  extraHeaders?: Readonly<Record<string, string>>,
): Promise<{ readonly status: number; readonly body: T | null }> {
  try {
    const response = await fetch(`${RUNTIME_API_URL}${path}`, {
      headers: { "x-tenant-id": await currentShopId(), ...extraHeaders },
      cache: "no-store",
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    if (!response.ok) return { status: response.status, body: null };
    return { status: response.status, body: (await response.json()) as T };
  } catch {
    return { status: 0, body: null };
  }
}

/**
 * Posts to a PUBLIC mutation route (Phase 17.1). Unlike `fetchItem`, the body is read regardless
 * of status: a 404 (unowned/unknown cart) or 422 (validation) still carries a JSON error envelope
 * the caller may want to distinguish from a network failure — only a thrown exception (the Runtime
 * API unreachable) collapses to `status: 0, body: null`.
 */
async function postItem<T>(
  path: string,
  body: unknown,
  extraHeaders?: Readonly<Record<string, string>>,
  timeoutMs: number = WRITE_TIMEOUT_MS,
): Promise<{ readonly status: number; readonly body: T | null }> {
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetch(`${RUNTIME_API_URL}${path}`, {
      method: "POST",
      headers: {
        "x-tenant-id": await currentShopId(),
        "content-type": "application/json",
        ...extraHeaders,
      },
      body: JSON.stringify(body),
      cache: "no-store",
      signal,
    });
    let parsed: T | null = null;
    try {
      parsed = (await response.json()) as T;
    } catch (error) {
      // The same signal covers the body: a response that sent its headers and then stalled is NOT a
      // success with an empty body - the outcome is unknown, so it is the network failure below.
      if (signal.aborted || isAbortError(error)) throw error;
      // An empty or non-JSON body (a 204, a proxy's HTML) is tolerated: the status still says what happened.
      parsed = null;
    }
    return { status: response.status, body: parsed };
  } catch {
    return { status: 0, body: null };
  }
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    ((error as { readonly name?: unknown }).name === "AbortError" ||
      (error as { readonly name?: unknown }).name === "TimeoutError")
  );
}

/** What the storefront may know about the shop without signing in (Plan 3C): its name, currency and site type. */
export interface PublicStore {
  readonly name: string;
  /** The store currency (ISO 4217): every price, cart and order of the shop is in it. */
  readonly currency: string;
  /** Fixed at sign-up: an online store, or a lead website that takes enquiries instead of orders. */
  readonly siteType: "store" | "lead_site";
}

/** One `GET /public/store` answer as a `PublicStore`, or `null` when it is not a usable one. */
function parsePublicStore(
  status: number,
  body: (Omit<PublicStore, "siteType"> & { siteType?: unknown }) | null,
): PublicStore | null {
  if (status !== 200 || body === null || typeof body.name !== "string") return null;
  if (typeof body.currency !== "string") return null;
  const siteType = body.siteType === undefined ? "store" : body.siteType;
  if (siteType !== "store" && siteType !== "lead_site") return null;
  return { name: body.name, currency: body.currency, siteType };
}

/**
 * The shop's name, currency and site type (`GET /public/store`); `null` when the Runtime API cannot
 * answer or names a site type this storefront does not know. A body without `siteType` (an older
 * runtime) is a store. Read fresh each call (the cart's currency check relies on that).
 */
export async function getPublicStore(): Promise<PublicStore | null> {
  const response = await fetchItem<Omit<PublicStore, "siteType"> & { siteType?: unknown }>(
    "/api/v1/public/store",
  );
  return parsePublicStore(response.status, response.body);
}

/** The homepage only wants a site type from `/public/store`: it gets 1.5 s, then it is a store. */
const PUBLIC_STORE_TIMEOUT_MS = 1_500;

/**
 * One shop's public facts for an EXPLICIT shop: it never reads request headers, so it is safe inside
 * `unstable_cache`. `no-store` at the fetch level and a hard 1.5 s deadline, so a hung Runtime cannot
 * hold a page. `null` for any failure, non-200 or unusable body; the caller decides what that means.
 */
export async function fetchPublicStore(shopId: string): Promise<PublicStore | null> {
  try {
    const response = await fetch(`${RUNTIME_API_URL}/api/v1/public/store`, {
      headers: { "x-tenant-id": shopId },
      cache: "no-store",
      signal: AbortSignal.timeout(PUBLIC_STORE_TIMEOUT_MS),
    });
    if (response.status !== 200) return null;
    const body = (await response.json().catch(() => null)) as Parameters<
      typeof parsePublicStore
    >[1];
    return parsePublicStore(response.status, body);
  } catch {
    return null;
  }
}

/**
 * The countries the shop ships to (`GET /public/shipping/countries`, Plan 3C), from its shipping
 * zones; `null` when the Runtime API cannot answer.
 */
export async function getShippableCountries(): Promise<ShippableCountries | null> {
  const response = await fetchItem<ShippableCountries>("/api/v1/public/shipping/countries");
  const body = response.body;
  if (
    response.status !== 200 ||
    body === null ||
    !Array.isArray(body.countries) ||
    typeof body.restOfWorld !== "boolean"
  ) {
    return null;
  }
  return { countries: body.countries, restOfWorld: body.restOfWorld };
}

/** A hung Runtime must not hang a page that only wants the settings: give up and use the defaults. */
const CHECKOUT_SETTINGS_TIMEOUT_MS = 3_000;

/**
 * One shop's checkout and customer-account switches (`GET /public/checkout-settings`, Wave 2a) for an
 * EXPLICIT shop: it never reads request headers, so it is safe inside `unstable_cache`. Always
 * `no-store` at the fetch level, 3 s timeout. `null` for any failure, non-200, or a body that is not
 * exactly a settings document; the caller decides what that means (never silently "no rules" here).
 */
export async function fetchPublicCheckoutSettings(
  shopId: string,
): Promise<PublicCheckoutSettings | null> {
  try {
    const response = await fetch(`${RUNTIME_API_URL}/api/v1/public/checkout-settings`, {
      headers: { "x-tenant-id": shopId },
      cache: "no-store",
      signal: AbortSignal.timeout(CHECKOUT_SETTINGS_TIMEOUT_MS),
    });
    if (response.status !== 200) return null;
    return parsePublicCheckoutSettings(await response.json().catch(() => null));
  } catch {
    return null;
  }
}

/**
 * One shop's cookie-notice switch (`GET /public/tracking/settings`, Tracking P2-D12) for an EXPLICIT shop:
 * no request headers are read, so it is safe inside `unstable_cache`. `no-store` at the fetch level, 3 s
 * timeout. `null` for any failure, non-200, or a body that is not exactly `{ cookieNoticeEnabled }`; the
 * caller decides what that means (the notice stays hidden: a failed read never blocks shopping).
 */
export async function fetchPublicTrackingSettings(
  shopId: string,
): Promise<PublicTrackingSettings | null> {
  try {
    const response = await fetch(`${RUNTIME_API_URL}/api/v1/public/tracking/settings`, {
      headers: { "x-tenant-id": shopId },
      cache: "no-store",
      signal: AbortSignal.timeout(CHECKOUT_SETTINGS_TIMEOUT_MS),
    });
    if (response.status !== 200) return null;
    return parsePublicTrackingSettings(await response.json().catch(() => null));
  } catch {
    return null;
  }
}

/** This request's shop's checkout settings, read fresh (no cache); `null` when they could not be read. */
export async function getPublicCheckoutSettings(): Promise<PublicCheckoutSettings | null> {
  return fetchPublicCheckoutSettings(await currentShopId());
}

/** Compatibility reads retained for main's category and collection callers. */
export function getCategories(): Promise<readonly CategorySummary[] | null> {
  return fetchList<CategorySummary>("/api/v1/public/categories");
}

export function getCollections(
  first: number = MAX_PAGE_SIZE,
): Promise<readonly CollectionSummary[] | null> {
  return fetchList<CollectionSummary>("/api/v1/public/collections", { first });
}

/** Products — Catalog (`GET /public/products`, Phase 9). */
export function getProducts(
  first: number = MAX_PAGE_SIZE,
): Promise<readonly ProductSummary[] | null> {
  return fetchList<ProductSummary>("/api/v1/public/products", { first });
}

/**
 * Product search (T5.15) — `GET /public/products?query=...`. Same route and `ProductSummary` DTO
 * as `getProducts`, just with the substring `query` param `apps/admin/src/http/
 * public-catalog-routes.ts` now forwards to `ListProducts`' case-insensitive substring search
 * (`services/catalog/src/application/list-products.use-case.ts`) — a stopgap, not the Search
 * context's eventual ranked relevance (see `docs/plans/BLOCKERS.md`'s T5.15 entry).
 */
export function searchProducts(
  query: string,
  first: number = MAX_PAGE_SIZE,
): Promise<readonly ProductSummary[] | null> {
  return fetchList<ProductSummary>("/api/v1/public/products", { query, first });
}

/** One product by slug (`GET /public/products/:slug`). Replaces the list-and-filter workaround that broke past 100 products. */
export async function getProductBySlug(slug: string): Promise<ProductSummary | null> {
  const { body } = await fetchItem<ProductSummary>(
    `/api/v1/public/products/${encodeURIComponent(slug)}`,
  );
  return body;
}

/** One collection by slug (`GET /public/collections/:slug`). */
export async function getCollectionBySlug(slug: string): Promise<CollectionSummary | null> {
  const { body } = await fetchItem<CollectionSummary>(
    `/api/v1/public/collections/${encodeURIComponent(slug)}`,
  );
  return body;
}

/**
 * One page of a collection's member products, in the collection's own curated order
 * (`GET /public/collections/:slug/products`, T5.20). Replaces the former `getProducts()` +
 * client-side intersection workaround, which silently dropped any member beyond the catalog's
 * first 100 products. Preserves `pageInfo` (unlike most `fetchList`-backed functions here) so the
 * collection page can render an honest "next page" control instead of truncating silently.
 */
export function getCollectionProducts(
  slug: string,
  first: number = MAX_PAGE_SIZE,
  after?: string,
): Promise<CursorPageResult<ProductSummary> | null> {
  return fetchPage<ProductSummary>(
    `/api/v1/public/collections/${encodeURIComponent(slug)}/products`,
    after !== undefined ? { first, after } : { first },
  );
}

/**
 * Prices — Pricing (`GET /public/prices`, Phase 9). Despite the route's summary comment
 * ("list published prices"), `ListPrices` filters only soft-deleted rows, not `status` — this
 * can return `"draft"` prices too. Callers must filter `status === "published"` themselves.
 * Plan 2C-1: the storefront no longer reads this for display or add-to-cart — a product's price is
 * its variants' (`priceOf` in `lib/catalog.ts`); the Pricing screen is not a price source.
 */
export function getPrices(first: number = MAX_PAGE_SIZE): Promise<readonly PriceSummary[] | null> {
  return fetchList<PriceSummary>("/api/v1/public/prices", { first });
}

/** Stock levels — Inventory (`GET /public/inventory`, Phase 9). */
export function getInventory(
  first: number = MAX_PAGE_SIZE,
): Promise<readonly InventoryItemSummary[] | null> {
  return fetchList<InventoryItemSummary>("/api/v1/public/inventory", { first });
}

/** Complete inventory or null: partial pages must never be used as stock caps. */
export async function getInventoryAll(): Promise<readonly InventoryItemSummary[] | null> {
  try {
    const shopId = await currentShopId();
    const items: InventoryItemSummary[] = [];
    const seen = new Set<string>();
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const query = new URLSearchParams({ first: String(MAX_PAGE_SIZE) });
      if (after !== undefined) query.set("after", after);
      const response = await fetch(`${RUNTIME_API_URL}/api/v1/public/inventory?${query}`, {
        headers: { "x-tenant-id": shopId },
        cache: "no-store",
      });
      if (!response.ok) return null;
      const body: unknown = await response.json();
      if (typeof body !== "object" || body === null) return null;
      const data = body as { items?: unknown; pageInfo?: unknown };
      if (!Array.isArray(data.items) || typeof data.pageInfo !== "object" || data.pageInfo === null)
        return null;
      if (
        !data.items.every((item: unknown) => {
          if (typeof item !== "object" || item === null) return false;
          const row = item as Record<string, unknown>;
          return (
            typeof row.id === "string" &&
            row.id.trim() !== "" &&
            typeof row.productId === "string" &&
            row.productId.trim() !== "" &&
            typeof row.warehouseId === "string" &&
            row.warehouseId.trim() !== "" &&
            (row.variantId === null ||
              (typeof row.variantId === "string" && row.variantId.trim() !== "")) &&
            (row.warehouseActive === undefined || typeof row.warehouseActive === "boolean") &&
            typeof row.onHand === "number" &&
            Number.isSafeInteger(row.onHand) &&
            row.onHand >= 0 &&
            typeof row.reserved === "number" &&
            Number.isSafeInteger(row.reserved) &&
            row.reserved >= 0 &&
            typeof row.available === "number" &&
            Number.isSafeInteger(row.available) &&
            row.available >= 0
          );
        })
      )
        return null;
      const info = data.pageInfo as { hasNextPage?: unknown; endCursor?: unknown };
      if (typeof info.hasNextPage !== "boolean") return null;
      items.push(...(data.items as InventoryItemSummary[]));
      if (!info.hasNextPage) return items;
      if (
        typeof info.endCursor !== "string" ||
        info.endCursor.trim() === "" ||
        seen.has(info.endCursor)
      )
        return null;
      seen.add(info.endCursor);
      after = info.endCursor;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Product reviews (T5.18, product detail page's DISPLAY-only review section) —
 * `GET /public/reviews/by-product/:productRef` (`apps/admin/src/http/public-reviews-routes.ts`).
 * Unlike `getPrices`/`getProducts`, this route already filters to `status: "published"` and the
 * `PublicReviewDto` it returns already omits `customerRef`/`status`/`productRef`/`reportCount` —
 * no further client-side trust-boundary filtering is needed here, unlike `lib/catalog.ts`'s
 * `isPublishedProduct`/`isPublishedCollection`. Writing a review is a separate, not-yet-built
 * capability gated on T5.16's customer-identity decision — no mutation function exists here.
 */
export function getProductReviews(
  productRef: string,
  first: number = MAX_PAGE_SIZE,
  after?: string,
): Promise<CursorPageResult<ProductReviewSummary> | null> {
  return fetchPage<ProductReviewSummary>(
    `/api/v1/public/reviews/by-product/${encodeURIComponent(productRef)}`,
    after !== undefined ? { first, after } : { first },
  );
}

export interface CurrentCartResponse {
  readonly cart: CartSummary | null;
}

export interface AddCartItemInput {
  readonly sessionRef: string;
  readonly productId: string;
  /** Plan 2A: the size/colour being bought. Omitted only for a single-variant product. */
  readonly variantId?: string;
  readonly quantity: number;
  readonly inventoryAvailable?: number;
}

/**
 * The guest Cart transport (Phase 17.1 — Guest Cart Foundation). Every call carries the caller's
 * `sessionRef` — read server-side from the storefront's own HttpOnly session cookie
 * (`apps/storefront/src/app/(store)/cart/actions.ts`), never accepted from the browser directly — which
 * the Runtime API checks against `cart.sessionRef` before any read/mutation. `POST` bodies never
 * carry a `customerRef`: these routes create and operate on guest carts only.
 *
 * `AddCartItemInput` carries no `unitPriceAmountMinor`/`currency` (H-01 remediation, Phase 17.1
 * security follow-up) — the route rejects those fields outright now; the price is always resolved
 * server-side from Pricing's published-price data, never from whatever this module sends.
 */
export function getCurrentCart(
  sessionRef: string,
): Promise<{ readonly status: number; readonly body: CurrentCartResponse | null }> {
  // H-05 (audit): sent as a header, not `?sessionRef=` — the caller's proof of cart ownership no
  // longer lands in the Runtime API's request log or any reverse-proxy access log in front of it
  // (see apps/admin/src/http/public-cart-routes.ts's own H-05 fix for the receiving side).
  return fetchItem<CurrentCartResponse>("/api/v1/public/carts/current", {
    "x-cart-session": sessionRef,
  });
}

export function createCart(
  sessionRef: string,
  currency: string,
): Promise<{ readonly status: number; readonly body: CartSummary | null }> {
  return postItem<CartSummary>("/api/v1/public/carts", { sessionRef, currency });
}

export function addCartItem(
  cartId: string,
  input: AddCartItemInput,
): Promise<{ readonly status: number; readonly body: CartSummary | null }> {
  return postItem<CartSummary>(`/api/v1/public/carts/${encodeURIComponent(cartId)}/items`, input);
}

export function changeCartItemQuantity(
  cartId: string,
  sessionRef: string,
  productId: string,
  quantity: number,
  variantId?: string,
): Promise<{ readonly status: number; readonly body: CartSummary | null }> {
  return postItem<CartSummary>(
    `/api/v1/public/carts/${encodeURIComponent(cartId)}/items/quantity`,
    { sessionRef, productId, quantity, ...(variantId === undefined ? {} : { variantId }) },
  );
}

export function removeCartItem(
  cartId: string,
  sessionRef: string,
  productId: string,
  variantId?: string,
): Promise<{ readonly status: number; readonly body: CartSummary | null }> {
  return postItem<CartSummary>(`/api/v1/public/carts/${encodeURIComponent(cartId)}/items/remove`, {
    sessionRef,
    productId,
    ...(variantId === undefined ? {} : { variantId }),
  });
}

export function clearCart(
  cartId: string,
  sessionRef: string,
): Promise<{ readonly status: number; readonly body: CartSummary | null }> {
  return postItem<CartSummary>(`/api/v1/public/carts/${encodeURIComponent(cartId)}/clear`, {
    sessionRef,
  });
}

export interface CustomerSessionSummary {
  /** Security's opaque `Session.id`. The ONLY value the storefront stores for an identity. */
  readonly sessionId: string;
  readonly customerRef: string;
  readonly expiresAt: string;
}

export interface CustomerProfile {
  readonly customerRef: string;
  readonly email: string;
  readonly name: string;
}

/**
 * The customer authentication transport (T5.17 — `apps/admin/src/http/public-auth-routes.ts`).
 *
 * **Every function here is called only from a Server Component or Server Action.** That is the same
 * rule the cart/checkout transports above follow ("the browser only ever talks to the storefront's
 * own server"), but here it is load-bearing rather than conventional: these calls carry a password
 * or a session id, the Runtime API has no CORS configured, and the session cookie is `httpOnly`
 * precisely so browser JavaScript can never read it to send one.
 *
 * The session id travels in the `x-customer-session` HEADER, never a query string — the same H-05
 * reasoning that moved `sessionRef` out of the cart routes' query string (request logs, and any
 * reverse-proxy/CDN access log in front of the service, capture URLs verbatim). Passwords are only
 * ever POST bodies, for the same reason and more so.
 *
 * Nothing here ever sends a `customerRef`: the server derives it from the session on every request.
 * Sending one would be meaningless at best (the routes have no field for it) and an attempt to act
 * as another customer at worst.
 */
/**
 * G-72: the response body now depends on which of the request-signup outcomes the Runtime API
 * chose — `{customerRef}` for a brand-new email (unchanged, immediate registration) or
 * `{outcome: "link-sent"}` for an email that's already known (guest or registered; D2: the two
 * are byte-identical, so this storefront call site cannot and must not try to tell them apart).
 */
export function registerCustomer(
  email: string,
  name: string,
  password: string,
  idempotencyKey: string,
): Promise<{
  readonly status: number;
  readonly body: { readonly customerRef: string } | { readonly outcome: "link-sent" } | null;
}> {
  return postItem<{ readonly customerRef: string } | { readonly outcome: "link-sent" }>(
    "/api/v1/public/auth/register",
    { email, name, password },
    { "Idempotency-Key": idempotencyKey },
  );
}

/**
 * G-72: completes a guest-to-account upgrade using the token from the emailed signup-completion
 * link. Idempotency-Key is still sent (the route is a POST write like `registerCustomer`), but the
 * route itself is NOT declared idempotent — replaying it would try to consume an already-consumed
 * token, which correctly fails rather than replaying a cached success.
 */
export function completeSignup(
  token: string,
  name: string,
  password: string,
  idempotencyKey: string,
): Promise<{
  readonly status: number;
  readonly body: { readonly customerRef: string; readonly email: string } | null;
}> {
  return postItem<{ readonly customerRef: string; readonly email: string }>(
    "/api/v1/public/auth/signup/complete",
    { token, name, password },
    { "Idempotency-Key": idempotencyKey },
  );
}

/**
 * No `Idempotency-Key`, deliberately — the route is not declared `idempotent` (replaying a cached
 * login would hand a second caller the first caller's session id; see the route's own comment).
 */
export function loginCustomer(
  email: string,
  password: string,
): Promise<{ readonly status: number; readonly body: CustomerSessionSummary | null }> {
  return postItem<CustomerSessionSummary>("/api/v1/public/auth/login", { email, password });
}

export function logoutCustomer(
  sessionId: string,
  idempotencyKey: string,
): Promise<{ readonly status: number; readonly body: { readonly revoked: boolean } | null }> {
  return postItem<{ readonly revoked: boolean }>(
    "/api/v1/public/auth/logout",
    {},
    { "x-customer-session": sessionId, "Idempotency-Key": idempotencyKey },
  );
}

/** Slides the session window forward. The session id is unchanged, so no cookie value is re-issued. */
export function refreshCustomerSession(
  sessionId: string,
): Promise<{ readonly status: number; readonly body: CustomerSessionSummary | null }> {
  return postItem<CustomerSessionSummary>(
    "/api/v1/public/auth/refresh",
    {},
    { "x-customer-session": sessionId },
  );
}

export function logoutCustomerEverywhere(
  sessionId: string,
  idempotencyKey: string,
): Promise<{ readonly status: number; readonly body: { readonly revoked: number } | null }> {
  return postItem<{ readonly revoked: number }>(
    "/api/v1/public/auth/logout-all",
    {},
    { "x-customer-session": sessionId, "Idempotency-Key": idempotencyKey },
  );
}

/** The signed-in customer's own profile — also the storefront's session-validity check (401 ⇒ signed out). */
export function getCustomerProfile(
  sessionId: string,
): Promise<{ readonly status: number; readonly body: CustomerProfile | null }> {
  return fetchItem<CustomerProfile>("/api/v1/public/auth/me", {
    "x-customer-session": sessionId,
  });
}

/** Promotes the caller's guest cart to their account on login (T5.16 §2's cart-continuity step). */
export function claimGuestCart(
  sessionId: string,
  cartId: string,
  sessionRef: string,
  idempotencyKey: string,
): Promise<{
  readonly status: number;
  readonly body: { readonly cartId: string; readonly assigned: boolean } | null;
}> {
  return postItem<{ readonly cartId: string; readonly assigned: boolean }>(
    "/api/v1/public/auth/claim-cart",
    { cartId, sessionRef },
    { "x-customer-session": sessionId, "Idempotency-Key": idempotencyKey },
  );
}

export interface WishlistItemSummary {
  readonly productRef: string;
  readonly addedAt: string;
  readonly shareToken: string | null;
}

export interface WishlistSummary {
  readonly id: string;
  readonly status: string;
  readonly items: readonly WishlistItemSummary[];
}

/**
 * The customer wishlist transport (T5.17 Part B — `apps/admin/src/http/public-wishlist-routes.ts`).
 * Same server-only rule as the auth transport above, and the same header for the session id.
 *
 * Note what no function here takes: **no `wishlistId` and no `customerRef`.** The routes address the
 * caller's own wishlist as `/me` and resolve it from the session, so there is no identifier for this
 * layer to hold, pass, or accidentally let a caller choose.
 */
export function getMyWishlist(
  sessionId: string,
): Promise<{ readonly status: number; readonly body: WishlistSummary | null }> {
  return fetchItem<WishlistSummary>("/api/v1/public/wishlists/me", {
    "x-customer-session": sessionId,
  });
}

export function addWishlistItem(
  sessionId: string,
  productRef: string,
  idempotencyKey: string,
): Promise<{ readonly status: number; readonly body: WishlistSummary | null }> {
  return postItem<WishlistSummary>(
    "/api/v1/public/wishlists/me/items",
    { productRef },
    { "x-customer-session": sessionId, "Idempotency-Key": idempotencyKey },
  );
}

export function removeWishlistItem(
  sessionId: string,
  productRef: string,
  idempotencyKey: string,
): Promise<{ readonly status: number; readonly body: WishlistSummary | null }> {
  return postItem<WishlistSummary>(
    "/api/v1/public/wishlists/me/items/remove",
    { productRef },
    { "x-customer-session": sessionId, "Idempotency-Key": idempotencyKey },
  );
}

export function shareWishlistItem(
  sessionId: string,
  productRef: string,
  idempotencyKey: string,
): Promise<{
  readonly status: number;
  readonly body: (WishlistSummary & { readonly shareToken: string }) | null;
}> {
  return postItem<WishlistSummary & { readonly shareToken: string }>(
    "/api/v1/public/wishlists/me/items/share",
    { productRef },
    { "x-customer-session": sessionId, "Idempotency-Key": idempotencyKey },
  );
}

/** `sessionRef` is the GUEST cart token — proof of cart ownership, distinct from the customer session. */
export function moveWishlistItemToCart(
  sessionId: string,
  productRef: string,
  sessionRef: string,
  idempotencyKey: string,
): Promise<{ readonly status: number; readonly body: WishlistSummary | null }> {
  return postItem<WishlistSummary>(
    "/api/v1/public/wishlists/me/items/move-to-cart",
    { productRef, sessionRef },
    { "x-customer-session": sessionId, "Idempotency-Key": idempotencyKey },
  );
}

export interface LoyaltyTransactionSummary {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly kind: string;
  readonly pointsDelta: number;
  readonly ref: string | null;
  readonly occurredAt: string;
}

export interface LoyaltyAccountSummary {
  readonly id: string;
  readonly status: string;
  readonly balance: number;
  readonly tierName: string;
  readonly transactions: readonly LoyaltyTransactionSummary[];
}

/**
 * The customer loyalty-balance transport (T5.19 — `apps/admin/src/http/public-loyalty-routes.ts`).
 * Same server-only rule and the same session header as the wishlist/auth transports above.
 *
 * Read-only, deliberately: earning, spending, cashback, redemption, and referral bonuses stay
 * admin/system-triggered — nothing a customer does directly here. A 404 means the signed-in
 * customer has no loyalty account yet (accounts are opened by an admin/system action, e.g. a first
 * purchase, never self-service) — `fetchItem` already collapses that to `{ status: 404, body: null
 * }`, which the caller must render as an honest "no account yet" state, never a fabricated
 * zero-balance account.
 */
export function getMyLoyaltyBalance(
  sessionId: string,
): Promise<{ readonly status: number; readonly body: LoyaltyAccountSummary | null }> {
  return fetchItem<LoyaltyAccountSummary>("/api/v1/public/loyalty/accounts/me", {
    "x-customer-session": sessionId,
  });
}

export interface CreateProductReviewInput {
  readonly productRef: string;
  readonly rating: number;
  readonly bodyText: string;
}

export interface ProductReviewWriteResult {
  readonly reviewId: string;
  readonly status: string;
}

/**
 * The review-authoring transport (T5.18-write — `apps/admin/src/http/public-reviews-routes.ts`).
 * Same server-only rule and the same session header as the wishlist/loyalty/auth transports
 * above. No `customerRef` field: the route derives the author from the session, exactly like
 * `addWishlistItem` derives the wishlist owner — there is nothing here for a caller to supply or
 * tamper with.
 *
 * `verifiedPurchase` is decided entirely server-side; this transport has no field to influence it
 * either way. The result is deliberately the minimal `{reviewId, status}` the backend actually
 * returns, not a fabricated full review — a fresh review is `"pending"` moderation, which the
 * caller should render as an honest "submitted, awaiting review" state, not echo back as though it
 * were already live.
 */
export function createProductReview(
  sessionId: string,
  input: CreateProductReviewInput,
  idempotencyKey: string,
): Promise<{ readonly status: number; readonly body: ProductReviewWriteResult | null }> {
  return postItem<ProductReviewWriteResult>("/api/v1/public/reviews", input, {
    "x-customer-session": sessionId,
    "Idempotency-Key": idempotencyKey,
  });
}

/**
 * The public lead-form submission body, exactly the strict zod body of
 * `apps/admin/src/http/public-leads-routes.ts` (no tenant: the shop comes from `x-tenant-id`).
 */
export interface CreateLeadBody {
  readonly formId: string;
  readonly name: string;
  readonly phone: string;
  readonly email?: string;
  readonly message?: string;
  readonly sessionId: string;
  readonly sessionAlreadyEmitted: boolean;
  readonly spamSignals: { readonly honeypot: boolean; readonly elapsedMs: number };
  readonly context: {
    readonly pageUrl: string | null;
    readonly referrer: string | null;
    readonly ip: string | null;
    readonly userAgent: string | null;
    readonly cookies: {
      readonly fbp?: string;
      readonly fbc?: string;
      readonly ttp?: string;
      readonly scid?: string;
      readonly ga?: string;
    };
    /** `_mb_id`, the master visitor cookie (Tracking P2-D8). Omitted when absent or malformed. */
    readonly visitorId?: string;
    /** Latest click per platform from the HttpOnly `_mb_clk` jar, inside each platform's window. */
    readonly clickIds?: readonly {
      readonly name: string;
      readonly value: string;
      readonly capturedAt: string;
    }[];
    /** UTM labels of the page the form sits on (from the referer's query). */
    readonly utm?: {
      readonly source?: string;
      readonly medium?: string;
      readonly campaign?: string;
      readonly content?: string;
      readonly term?: string;
    };
  };
}

/**
 * What the visitor's browser carried when they placed an order (Tracking P2-D8): the optional `tracking` object of
 * `POST /public/checkouts/:id/complete`, exactly the strict zod body of `apps/admin/src/http/public-checkout-tracking.ts`.
 * Built ONLY by `lib/tracking-snapshot.ts` from the server-side cookie jar and request headers.
 */
export interface CheckoutTracking {
  readonly visitorId?: string;
  readonly sessionId?: string;
  readonly ip?: string;
  readonly userAgent?: string;
  readonly pageUrl?: string;
  readonly cookies?: {
    readonly fbp?: string;
    readonly fbc?: string;
    readonly ttp?: string;
    readonly scid?: string;
    readonly ga?: string;
  };
  readonly clickIds?: readonly {
    readonly name: string;
    readonly value: string;
    readonly capturedAt: string;
  }[];
  readonly utm?: {
    readonly source?: string;
    readonly medium?: string;
    readonly campaign?: string;
    readonly content?: string;
    readonly term?: string;
  };
}

/** The route's 201 body: what the lead was decided as (`emit` = forward it, Plan D). */
export interface CreateLeadResult {
  readonly leadId: string;
  readonly eventId: string;
  readonly emission: "emit" | "suppressed" | "spam";
}

const LEAD_EMISSIONS: ReadonlySet<unknown> = new Set(["emit", "suppressed", "spam"]);

export function isCreateLeadResult(value: unknown): value is CreateLeadResult {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.leadId === "string" &&
    v.leadId !== "" &&
    typeof v.eventId === "string" &&
    v.eventId !== "" &&
    LEAD_EMISSIONS.has(v.emission)
  );
}

/** The `fields[].field` strings of an API error envelope (422), in order; anything else is `[]`. */
export function validationFieldsOf(value: unknown): readonly string[] {
  if (typeof value !== "object" || value === null) return [];
  const fields = (value as { readonly fields?: unknown }).fields;
  if (!Array.isArray(fields)) return [];
  return fields.flatMap((issue: unknown) => {
    if (typeof issue !== "object" || issue === null) return [];
    const field = (issue as { readonly field?: unknown }).field;
    return typeof field === "string" ? [field] : [];
  });
}

/**
 * Lead Part C: an anonymous lead-form submission. The body is `unknown` on purpose: the caller
 * checks it with `isCreateLeadResult` (201) or `validationFieldsOf` (422). The key is stored on the
 * lead server-side, so a repeat with the same key replays the saved result (`Idempotency-Key`,
 * 8-128 letters, digits and hyphens).
 */
export function createLead(
  body: CreateLeadBody,
  idempotencyKey: string,
): Promise<{ readonly status: number; readonly body: unknown }> {
  return postItem<unknown>("/api/v1/public/leads", body, { "Idempotency-Key": idempotencyKey });
}

export interface CheckoutAddressInput {
  /** Plan 3A: who receives the order and how to reach them. */
  readonly name?: string;
  readonly phone?: string;
  readonly line1: string;
  readonly line2?: string;
  readonly city: string;
  /** May be empty. */
  readonly postalCode: string;
  readonly country: string;
  /** Plan 3C: ISO 3166-2 code (e.g. `EG-C`), required for a country with province data. */
  readonly province?: string | null;
}

/** An address as the session returns it to its owner: the recipient keys are null when never given. */
export type CheckoutAddressSummary = Omit<CheckoutAddressInput, "name" | "phone"> & {
  readonly name?: string | null;
  readonly phone?: string | null;
};

export interface CheckoutSessionItemSummary {
  readonly productId: string;
  /** Plan 2A: the variant snapshot carried from the Cart line; null on a line added before variants. */
  readonly variantId?: string | null;
  readonly sku?: string | null;
  readonly title?: string | null;
  readonly variantTitle?: string | null;
  readonly quantity: number;
  readonly unitPriceAmountMinor: number;
  /** Plan 2C-3: the line's picture; null/absent shows the placeholder. */
  readonly imageUrl?: string | null;
}

export interface CheckoutTotalsSummary {
  readonly subtotalMinor: number;
  readonly shippingMinor: number;
  readonly taxMinor: number;
  readonly grandTotalMinor: number;
  /** Plan 3C: the tax is already inside the prices (the total does not add it again). */
  readonly taxIncluded?: boolean;
  /** Plan 3C: the name of the shipping rate the shopper chose. */
  readonly shippingName?: string | null;
  /** Discounts Part 3: what the applied discounts took off the items (absent on an older API). */
  readonly discountMinor?: number;
  /** Discounts Part 3: what the applied discounts took off the shipping (absent on an older API). */
  readonly shippingDiscountMinor?: number;
}

/** A code the shopper entered and whether it applies; `reason` is a stable token the storefront words. */
export interface CheckoutDiscountCodeSummary {
  readonly code: string;
  readonly applicable: boolean;
  readonly reason: string | null;
}

/** One discount that took something off — its title and amount only, never promotion internals. */
export interface CheckoutAppliedDiscountSummary {
  readonly title: string;
  readonly code: string | null;
  readonly discountClass: string;
  readonly amountMinor: number;
}

export interface CheckoutDiscountSummary {
  readonly codes: readonly CheckoutDiscountCodeSummary[];
  readonly applied: readonly CheckoutAppliedDiscountSummary[];
}

export interface CheckoutSessionSummary {
  readonly id: string;
  readonly status: string;
  readonly currency: string;
  readonly items: readonly CheckoutSessionItemSummary[];
  readonly totals: CheckoutTotalsSummary | null;
  readonly shippingAddress: CheckoutAddressSummary | null;
  readonly billingAddress: CheckoutAddressSummary | null;
  /** The receipt address a guest gave (WP-1, G-52) — `null` until set. Completing needs it. */
  readonly contactEmail: string | null;
  readonly selectedShippingMethod: string | null;
  /** The payment method the shopper selected ("cod", "stripe"…), or null before they choose. */
  readonly selectedPaymentMethod: string | null;
  readonly orderRef: string | null;
  /**
   * A payment intent is attached to this checkout (owned GET only; never the reference itself). A
   * placed cash-on-delivery order whose initiation succeeded has nothing left to do at `/checkout`:
   * only `true` sends it to the receipt. `false` or absent (an older API) keeps the payment-only retry.
   */
  readonly paymentInitiated?: boolean;
  /** The placed order's number ("1001"), or null before an order exists (absent on an older API). */
  readonly orderNumber?: string | null;
  /** Part 4: this checkout pays a merchant's draft order — its discount and shipping are fixed. */
  readonly draftInvoice?: { readonly draftNumber: string } | null;
  /** Discounts Part 3: the entered codes and what was taken off (absent on an older API). */
  readonly discount?: CheckoutDiscountSummary;
}

export interface ShippingQuoteSummary {
  /** The id of the shop's rate: what `selectShipping` sends back. */
  readonly method: string;
  /** Plan 3C: the rate's name as the merchant wrote it. */
  readonly name: string;
  readonly description?: string | null;
  readonly rateAmountMinor: number;
}

export interface PaymentIntentRequestSummary {
  readonly paymentMethodRef: string;
  readonly provider: string;
  readonly amountMinor: number;
  readonly currency: string;
}

type CheckoutResult = { readonly status: number; readonly body: CheckoutSessionSummary | null };

/**
 * Wave 2a: when the shop requires sign-in to check out, the server wants the same proof every
 * customer route takes, the opaque session id in `x-customer-session`, on checkout create and
 * complete. Absent when nobody is signed in (a guest sends nothing, as before).
 */
function customerSessionHeader(
  customerSessionId: string | undefined,
): Readonly<Record<string, string>> | undefined {
  return customerSessionId === undefined || customerSessionId === ""
    ? undefined
    : { "x-customer-session": customerSessionId };
}

/**
 * The guest Checkout transport (Phase 2 — Public checkout). Same ownership model as the guest Cart
 * transport above: every call carries the caller's `sessionRef` — in the `x-cart-session` header on
 * reads, in the body on writes — which the Runtime API checks against `session.sessionRef`. No
 * function here ever sends a price, a rate, an amount, or a `customerRef` — every one of those is
 * re-derived server-side by `public-checkout-routes.ts`.
 */
export function startCheckout(
  sessionRef: string,
  cartRef: string,
  currency: string,
  customerSessionId?: string,
): Promise<CheckoutResult> {
  return postItem<CheckoutSessionSummary>(
    "/api/v1/public/checkouts",
    { sessionRef, cartRef, currency },
    customerSessionHeader(customerSessionId),
  );
}

export function getCheckoutSession(
  checkoutSessionId: string,
  sessionRef: string,
): Promise<CheckoutResult> {
  return fetchItem<CheckoutSessionSummary>(
    `/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}`,
    { "x-cart-session": sessionRef },
  );
}

export function loadCheckoutItems(
  checkoutSessionId: string,
  sessionRef: string,
  cartId: string,
): Promise<CheckoutResult> {
  return postItem<CheckoutSessionSummary>(
    `/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/items`,
    { sessionRef, cartId },
  );
}

/** Order operations Parts 3–4: what a recovery or invoice link holds — shop, items, total; no personal data. */
export interface CheckoutLinkPreview {
  readonly purpose: "recovery" | "invoice";
  /** "D3" for an invoice; null for recovery. */
  readonly draftNumber: string | null;
  /** Invoice only: the order was already placed. */
  readonly completed: boolean;
  readonly shopName: string;
  readonly itemCount: number;
  readonly items: readonly {
    readonly title: string | null;
    readonly variantTitle: string | null;
    readonly quantity: number;
    readonly imageUrl: string | null;
  }[];
  readonly totalMinor: number;
  /** Invoice only: the tax could not be estimated, so `totalMinor` is the total BEFORE tax. */
  readonly taxPending: boolean;
  readonly currency: string;
}

/** The caller's OWN new (or resumed) checkout, and how many lines could not be sold any more. */
export interface CheckoutLinkClaim {
  readonly checkoutSessionId: string;
  readonly droppedItems: number;
}

/** A GET with no side effect: safe for page renders and link-preview bots. */
export function getCheckoutLinkPreview(
  token: string,
): Promise<{ readonly status: number; readonly body: CheckoutLinkPreview | null }> {
  return fetchItem<CheckoutLinkPreview>(
    `/api/v1/public/checkout-links/${encodeURIComponent(token)}/preview`,
  );
}

/** The ONLY call that claims a link — made by the landing page's button (a server action), never a render. */
export function claimCheckoutLink(
  token: string,
  sessionRef: string,
): Promise<{ readonly status: number; readonly body: CheckoutLinkClaim | null }> {
  return postItem<CheckoutLinkClaim>("/api/v1/public/checkout-links/claim", { token, sessionRef });
}

export function setCheckoutBillingAddress(
  checkoutSessionId: string,
  sessionRef: string,
  address: CheckoutAddressInput,
): Promise<CheckoutResult> {
  return postItem<CheckoutSessionSummary>(
    `/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/billing-address`,
    { sessionRef, ...address },
  );
}

export function setCheckoutContact(
  checkoutSessionId: string,
  sessionRef: string,
  email: string,
  marketingOptIn?: boolean,
): Promise<CheckoutResult> {
  // Wave 2a: the answer travels only when the shop asked the question (the box was shown).
  return postItem<CheckoutSessionSummary>(
    `/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/contact`,
    { sessionRef, email, ...(marketingOptIn === undefined ? {} : { marketingOptIn }) },
  );
}

export function setCheckoutShippingAddress(
  checkoutSessionId: string,
  sessionRef: string,
  address: CheckoutAddressInput,
): Promise<CheckoutResult> {
  return postItem<CheckoutSessionSummary>(
    `/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/shipping-address`,
    { sessionRef, ...address },
  );
}

export function requestCheckoutShippingQuote(
  checkoutSessionId: string,
  sessionRef: string,
): Promise<{
  readonly status: number;
  readonly body: { readonly quotes: readonly ShippingQuoteSummary[] } | null;
}> {
  return postItem(
    `/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/shipping-quote`,
    { sessionRef },
  );
}

export function selectCheckoutShipping(
  checkoutSessionId: string,
  sessionRef: string,
  method: string,
): Promise<CheckoutResult> {
  return postItem<CheckoutSessionSummary>(
    `/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/shipping-selection`,
    { sessionRef, method },
  );
}

export function requestCheckoutTax(
  checkoutSessionId: string,
  sessionRef: string,
): Promise<{ readonly status: number; readonly body: { readonly taxMinor: number } | null }> {
  return postItem(`/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/tax`, {
    sessionRef,
  });
}

export function selectCheckoutPayment(
  checkoutSessionId: string,
  sessionRef: string,
  paymentMethodRef: string,
  provider: string,
): Promise<CheckoutResult> {
  return postItem<CheckoutSessionSummary>(
    `/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/payment-selection`,
    { sessionRef, paymentMethodRef, provider },
  );
}

/** Applies a typed discount code. Sends the code only — the runtime re-derives every amount. */
export function applyCheckoutDiscountCode(
  checkoutSessionId: string,
  sessionRef: string,
  code: string,
): Promise<{ readonly status: number; readonly body: unknown }> {
  return postItem<unknown>(
    `/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/discount-codes`,
    { sessionRef, code },
  );
}

/**
 * Removes a code. The DELETE has no body, so ownership travels in the `x-cart-session` header —
 * the form `resolveSessionRef` prefers (the querystring one is deprecated and only logs a warning).
 */
export async function removeCheckoutDiscountCode(
  checkoutSessionId: string,
  sessionRef: string,
  code: string,
): Promise<{ readonly status: number; readonly body: unknown }> {
  try {
    const response = await fetch(
      `${RUNTIME_API_URL}/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/discount-codes/${encodeURIComponent(code)}`,
      {
        method: "DELETE",
        headers: { "x-tenant-id": await currentShopId(), "x-cart-session": sessionRef },
        cache: "no-store",
      },
    );
    return { status: response.status, body: await response.json().catch(() => null) };
  } catch {
    return { status: 0, body: null };
  }
}

export function recalculateCheckout(
  checkoutSessionId: string,
  sessionRef: string,
): Promise<CheckoutResult> {
  return postItem<CheckoutSessionSummary>(
    `/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/recalculate`,
    { sessionRef },
  );
}

/**
 * The `Idempotency-Key` HEADER is the real replay protection (see the C-2 note on `completeBody`
 * in `apps/admin/src/http/checkout-routes.ts`) — the body's `idempotencyKey` field is sent too,
 * because the use case's contract requires it, but callers must not rely on the body field alone.
 */
export function completeCheckout(
  checkoutSessionId: string,
  sessionRef: string,
  idempotencyKey: string,
  customerSessionId?: string,
  tracking?: CheckoutTracking,
): Promise<CheckoutResult> {
  return postItem<CheckoutSessionSummary>(
    `/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/complete`,
    { sessionRef, idempotencyKey, ...(tracking === undefined ? {} : { tracking }) },
    { "Idempotency-Key": idempotencyKey, ...customerSessionHeader(customerSessionId) },
    CHECKOUT_COMPLETE_TIMEOUT_MS,
  );
}

export function generateCheckoutPaymentIntentRequest(
  checkoutSessionId: string,
  sessionRef: string,
): Promise<{ readonly status: number; readonly body: PaymentIntentRequestSummary | null }> {
  return fetchItem<PaymentIntentRequestSummary>(
    `/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/payment-intent-request`,
    { "x-cart-session": sessionRef },
  );
}

/**
 * The payment methods this merchant offers (`GET /public/payment-methods`, WP-13). The API returns
 * provider keys only — no display name and, by design, no priority — so the storefront renders
 * them in the order given and never invents, orders or defaults one. `null` means the list could
 * not be loaded (distinct from `[]`: the merchant enabled nothing).
 */
export async function getPaymentMethods(): Promise<readonly string[] | null> {
  const response = await fetchItem<{ readonly methods?: readonly string[] }>(
    "/api/v1/public/payment-methods",
  );
  if (response.status < 200 || response.status >= 300 || response.body === null) return null;
  return response.body.methods ?? null;
}

export interface InitiatedPaymentSummary {
  readonly checkoutSessionId: string;
  /** The method the shopper selected — echoed by the API, never chosen by the storefront. */
  readonly provider: string;
  readonly paymentIntentId: string;
  readonly status: string;
  /** Present only on the call that opened the intent (a repeat call resumes it without one). */
  readonly clientHandle?: string;
}

/**
 * Opens the payment for the caller's COMPLETED checkout (`POST .../payment`). The body is the
 * `sessionRef` alone - the route is `.strict()` and reads the shopper's selection off the session,
 * so this function has no provider, amount or currency to send.
 *
 * `idempotencyKey` is the shopper's stable payment-attempt key (one per checkout session, kept by the
 * client across retries): the transport claims it, so a retry after a lost response REPLAYS the
 * original answer - including the `clientHandle` a bare repeat call never returns - and a retry
 * while the first call is still opening the intent gets the in-flight conflict instead of a second
 * payment.
 */
export function initiateCheckoutPayment(
  checkoutSessionId: string,
  sessionRef: string,
  idempotencyKey: string,
): Promise<{ readonly status: number; readonly body: InitiatedPaymentSummary | null }> {
  return postItem<InitiatedPaymentSummary>(
    `/api/v1/public/checkouts/${encodeURIComponent(checkoutSessionId)}/payment`,
    { sessionRef },
    { "Idempotency-Key": idempotencyKey },
    CHECKOUT_PAYMENT_TIMEOUT_MS,
  );
}
