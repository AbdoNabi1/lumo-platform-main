import { z } from "zod";
import type { Category, Collection, Product } from "@platform/catalog";
import { defineRoute, type RouteDefinition } from "@platform/http";
import type { InventoryItem } from "@platform/inventory";
import type { Price } from "@platform/pricing";
import type { Paginated } from "@platform/types";
import { NotFoundError, toErrorEnvelope } from "@platform/utils";
import type { WiredAdmin } from "../composition";
import { variantTitleOf } from "./merchandise-resolution";
import {
  ALL_MEDIA,
  featuredImageOf,
  hoverImageOf,
  LIST_MEDIA,
  loadImages,
  mapProductPage,
  productMedia,
  variantImageIdOf,
  type ImageDto,
  type ImageIndex,
} from "./product-images";

const pageQuery = z.object({
  first: z.coerce.number().int().positive().optional(),
  after: z.string().optional(),
  last: z.coerce.number().int().positive().optional(),
  before: z.string().optional(),
});

/**
 * `GET /public/products` only — a substring `query` (T5.15, storefront search). Kept as its own
 * schema rather than widened onto the shared `pageQuery` above: `pageQuery` also backs categories/
 * collections/prices/inventory, none of which have a `query`-aware `list()` use case, so adding the
 * field there would silently accept and drop it for those routes instead of validating it.
 * `ListProductsInput` (`services/catalog/src/application/list-products.use-case.ts`) already
 * declares `query?: string` and `ListProducts.execute()` already delegates to a case-insensitive
 * substring search when it's present — this schema just lets the public route forward it.
 */
/** Online Store Part 3: `?ids=` takes at most this many product ids. */
export const PUBLIC_PRODUCT_IDS_MAX = 50;
/** Online Store Part 3: `?sort=newest` takes `first` 1-50 (default 8). */
export const NEWEST_PRODUCTS_MAX = 50;
const NEWEST_PRODUCTS_DEFAULT = 8;

const PRODUCT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The distinct product ids of a `?ids=` value, in order (surrounding spaces and empty entries are
 * dropped), or null when there are none, more than {@link PUBLIC_PRODUCT_IDS_MAX}, or one is malformed.
 */
export function parseProductIds(raw: string): readonly string[] | null {
  const ids = [
    ...new Set(
      raw
        .split(",")
        .map((id) => id.trim())
        .filter((id) => id !== ""),
    ),
  ];
  if (ids.length === 0 || ids.length > PUBLIC_PRODUCT_IDS_MAX) return null;
  return ids.every((id) => PRODUCT_ID_PATTERN.test(id)) ? ids : null;
}

const publicProductsQuery = pageQuery
  .extend({
    query: z.string().min(1).optional(),
    ids: z.string().optional(),
    sort: z.enum(["newest"]).optional(),
  })
  .superRefine((q, ctx) => {
    if (q.ids !== undefined) {
      const clashes = (["query", "after", "before", "first", "last", "sort"] as const).filter(
        (key) => q[key] !== undefined,
      );
      if (parseProductIds(q.ids) === null) {
        ctx.addIssue({ code: "custom", path: ["ids"], message: "INVALID_IDS" });
      }
      for (const key of clashes) {
        ctx.addIssue({ code: "custom", path: [key], message: "NOT_WITH_IDS" });
      }
    }
    if (q.sort !== undefined) {
      for (const key of ["query", "after", "before", "last"] as const) {
        if (q[key] !== undefined) {
          ctx.addIssue({ code: "custom", path: [key], message: "NOT_WITH_SORT" });
        }
      }
      if (q.first !== undefined && q.first > NEWEST_PRODUCTS_MAX) {
        ctx.addIssue({ code: "custom", path: ["first"], message: "FIRST_TOO_LARGE" });
      }
    }
  });

const slugParams = z.object({ slug: z.string().min(1) });

/**
 * The public, unauthenticated storefront read surface (Sprint 9 hardening) — products/categories/
 * collections/prices/inventory, mounted on the SAME Runtime Gateway HTTP server as every admin
 * route (not a parallel API), at `/public/*` paths, `public: true` so the pipeline skips
 * authentication and the permission guard (`packages/http/src/route.ts`) — the routes below
 * intentionally reuse `admin.publicReads`' unguarded controllers rather than the guarded
 * `*AdminController` wrappers, which would otherwise either silently allow everything
 * (`AllowAllAccessControl`) or silently deny everything (Keto, no policy for a fabricated anonymous
 * principal) depending on the deployment. Write routes are not present here and never will be —
 * this file is read-only by construction.
 *
 * ── Domain aggregates are never put on the wire (added when this surface was first exercised) ──
 * Every `list()` use case behind these routes returns `Paginated<TAggregate>` — real domain
 * entities, not DTOs. `Entity` holds `props`/`_id` as `protected`, which is a compile-time
 * modifier only: at runtime they are ordinary own enumerable properties, so Fastify's
 * `JSON.stringify` emitted the aggregate's internals verbatim. Verified against `Collection`:
 *
 *   {"items":[{"props":{"name":"Featured Toys","slug":{"props":{"value":"featured-toys"}},
 *     "status":"draft","productIds":[],"deleted":false},"_id":{"props":"01J..."},
 *     "_domainEvents":{"events":[{"eventId":"evt-1","eventName":"collection.created",...}]},
 *     "_version":0}]}
 *
 * That leaked `_domainEvents` (the unpublished domain-event stream), `_version` (the optimistic
 * lock), and `deleted` to anonymous callers, and nested every field under `props` — so no consumer
 * could read `name`/`slug` at the documented path either. The mappers below are the boundary that
 * was missing: each route now projects its aggregate to an explicit, flat, public-safe DTO. Adding
 * a field here is a deliberate act; it can no longer happen by adding one to a domain aggregate.
 */

export interface PageResponse {
  readonly status: number;
  readonly body: unknown;
}

/**
 * Projects a controller's `Paginated<TAggregate>` body through `toDto`, leaving `pageInfo` and any
 * non-2xx error envelope untouched (an error body is not a page and must not be mapped). Exported
 * so any route that returns a `Paginated<TAggregate>` can flatten it to a DTO the same way, instead
 * of re-deriving this — `admin-routes.ts`'s `GET /orders` is the first authenticated (non-public)
 * consumer.
 */
export function mapPage<TAggregate, TDto>(
  response: PageResponse,
  toDto: (aggregate: TAggregate) => TDto,
): PageResponse {
  if (response.status < 200 || response.status >= 300) return response;
  const page = response.body as Paginated<TAggregate>;
  return {
    status: response.status,
    body: { items: page.items.map(toDto), pageInfo: page.pageInfo },
  };
}

/**
 * Every DTO below is declared with an explicit, fully-primitive interface rather than an inferred
 * or `unknown` return type. That is load-bearing: `Product.status` is a `PublishState` VALUE OBJECT
 * (not a string) and `Product.sku`/`slug` are `Sku`/`Slug` — an inferred mapper happily passes the
 * whole VO through and re-creates the nested-`props` leak one field at a time. With these types the
 * compiler rejects any field that is not already flattened to a primitive.
 */

export interface PublicVariantDto {
  readonly id: string;
  readonly sku: string;
  readonly priceAmountMinor: number;
  readonly currency: string;
  /** Plan 2A: this variant's position in the option matrix (`{ Size: "L" }`); `null` for a plain variant. */
  readonly selection: Readonly<Record<string, string>> | null;
  /** Plan 2A: human label in the product's option order (`"Red / L"`); `null` when no selection. */
  readonly title: string | null;
  /**
   * Plan 2C-1: the struck-through "was" price, always above `priceAmountMinor`; `null` when unset.
   * Cost, barcode and weight are deliberately NOT here — they are staff-only (see `toProductDto`).
   */
  readonly compareAtAmountMinor: number | null;
  /**
   * Plan 2B-1: true when the variant is untracked or keeps selling past zero, so the storefront never
   * shows "out of stock" for it. Only this DERIVED flag is public; the two switches behind it are not.
   */
  readonly sellableWhenOutOfStock: boolean;
  /**
   * Plan 2C-3: the id (in `media`) of the picture to show when the shopper picks this variant; null when
   * the variant has none of its own.
   */
  readonly imageId: string | null;
}

export interface PublicProductDto {
  readonly id: string;
  readonly sku: string;
  readonly name: string;
  readonly slug: string;
  readonly status: string;
  /** Plan 2C-1: plain text — the storefront renders it as text, never as HTML. */
  readonly description: string | null;
  readonly productType: string | null;
  readonly tags: readonly string[];
  /** Plan 2A: the declared options the shopper picks from, in display order. */
  readonly options: readonly { readonly name: string; readonly values: readonly string[] }[];
  readonly variants: readonly PublicVariantDto[];
  /**
   * Plan 2C-3: the product's pictures in the merchant's order (first = featured), each `{ id, url, alt,
   * width, height }` and nothing else. The by-slug read carries them all; a list page carries the first
   * few, enough for the card.
   */
  readonly media: readonly ImageDto[];
  /** The first picture, for product cards; null when the product has none. */
  readonly featuredImage: ImageDto | null;
  /** The second picture, shown when a shopper hovers a card; null when there is only one. */
  readonly hoverImage: ImageDto | null;
}

export interface PublicCategoryDto {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly parentId: string | null;
}

export interface PublicCollectionDto {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly status: string;
  readonly productIds: readonly string[];
}

export interface PublicPriceDto {
  readonly id: string;
  readonly productId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly status: string;
}

export interface PublicInventoryDto {
  readonly id: string;
  readonly productId: string;
  /** Plan 2B-1: the variant this stock belongs to; null on a legacy product-level row. */
  readonly variantId: string | null;
  readonly warehouseId: string;
  readonly warehouseActive: boolean;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}

/**
 * Public product projection — identity, naming, publish state, descriptive text, purchasable
 * variants and (Plan 2C-3) the product's pictures: `{ id, url, alt, width, height }` each, never a
 * storage key or a tenant id. Of a variant's Plan 2C-1 `attributes` ONLY `compareAtPrice` is exposed: `cost` is
 * merchant margin, and barcode / weight / shipping flags are not something the storefront needs.
 * Adding a field here is a deliberate act (see the "SECURITY" test in `public-catalog-routes.test.ts`).
 */
function toProductDto(product: Product, images: ImageIndex): PublicProductDto {
  const options = product.options.map((o) => ({ name: o.name, values: [...o.values] }));
  return {
    id: product.id.value,
    sku: product.sku.value,
    name: product.name,
    slug: product.slug.value,
    status: product.status.value,
    description: product.details.description,
    productType: product.details.productType,
    tags: [...product.details.tags],
    options,
    variants: product.variants.map((variant) => ({
      id: variant.id.value,
      sku: variant.sku.value,
      priceAmountMinor: variant.price.amountMinor,
      currency: variant.price.currency,
      selection: variant.selection?.values ?? null,
      title: variantTitleOf(options, variant.selection?.values ?? null),
      compareAtAmountMinor: variant.attributes.compareAtPrice?.amountMinor ?? null,
      sellableWhenOutOfStock: !variant.isStockLimited(),
      imageId: variantImageIdOf(variant, images),
    })),
    media: productMedia(product, images),
    featuredImage: featuredImageOf(product, images),
    hoverImage: hoverImageOf(product, images),
  };
}

/** Public category projection — the storefront navigation tree's node shape. */
function toCategoryDto(category: Category): PublicCategoryDto {
  return {
    id: category.id.value,
    name: category.name,
    slug: category.slug.value,
    parentId: category.parentId,
  };
}

/** Public collection projection — curated membership order is part of the contract. */
function toCollectionDto(collection: Collection): PublicCollectionDto {
  return {
    id: collection.id.value,
    name: collection.name,
    slug: collection.slug.value,
    status: collection.status,
    productIds: [...collection.productIds],
  };
}

/**
 * Public price projection — `compareAt`/`cost`/`taxClassRef` are deliberately withheld: `cost` is
 * merchant-confidential margin data that anonymous callers must never receive.
 */
function toPriceDto(price: Price): PublicPriceDto {
  return {
    id: price.id.value,
    productId: price.product.value,
    amountMinor: price.amount.amountMinor,
    currency: price.amount.currency,
    status: price.status,
  };
}

/**
 * Public inventory projection — availability only; the live `reservations` set is withheld, as it
 * would expose other customers' in-flight carts.
 */
function toInventoryDto(
  item: InventoryItem,
  activeWarehouseIds: ReadonlySet<string>,
): PublicInventoryDto {
  return {
    id: item.id.value,
    productId: item.product.value,
    variantId: item.variantRef,
    warehouseId: item.warehouseId.value,
    warehouseActive: activeWarehouseIds.has(item.warehouseId.value),
    onHand: item.stockLevel.onHand,
    reserved: item.stockLevel.reserved,
    available: item.stockLevel.available,
  };
}

/**
 * The public price surface must never serve unpublished prices. `ListPrices` deliberately does
 * not filter by status — the authenticated admin surface shares that use case and needs drafts.
 * So the boundary filters here instead. Note the consequence: `pageInfo` still describes the
 * unfiltered page, so a page can come back with fewer items than `first` while `hasNextPage`
 * is true. That is correct for a cursor API — the caller follows the cursor — but it means
 * callers must not treat "fewer than requested" as "end of list".
 */
function publishedOnly(response: PageResponse): PageResponse {
  if (response.status < 200 || response.status >= 300) return response;
  const page = response.body as { items: readonly PublicPriceDto[]; pageInfo: unknown };
  return {
    status: response.status,
    body: {
      items: page.items.filter((price) => price.status === "published"),
      pageInfo: page.pageInfo,
    },
  };
}

/**
 * Plan 2C-1: lists and search show only LISTED products (published — never draft, unlisted or
 * archived). Until now the API returned drafts and archived products too and the storefront hid
 * them client-side. As with `publishedOnly` above, `pageInfo` still describes the unfiltered page,
 * so a page can hold fewer items than `first` while `hasNextPage` is true: follow the cursor.
 */
function listedProductsOnly(response: PageResponse): PageResponse {
  if (response.status < 200 || response.status >= 300) return response;
  const page = response.body as Paginated<Product>;
  return {
    status: response.status,
    body: {
      ...page,
      items: page.items.filter((product) => product.status.isListed && !product.deleted),
    },
  };
}

/**
 * The 404 for a product that exists but is not for sale (draft, archived, deleted). Built exactly
 * as `GetProductBySlug` builds it for a missing slug, so the two are indistinguishable on the wire.
 */
const PRODUCT_NOT_FOUND_RESPONSE: PageResponse = {
  status: 404,
  body: toErrorEnvelope(new NotFoundError("Product not found")),
};

export function publicCatalogRoutes(admin: WiredAdmin): readonly RouteDefinition[] {
  return [
    defineRoute({
      method: "GET",
      path: "/public/products",
      version: 1,
      permission: "products:read",
      public: true,
      summary:
        "Public: list listed (published) products (cursor pagination, optional substring `query` search; `ids` reads up to 50 by id, `sort=newest` the newest)",
      schema: { querystring: publicProductsQuery },
      // ADR-0014: ListProductsInput now requires tenantId, from the already-verified
      // context.tenantId (packages/http's tenant-resolution chain) — this route is `public: true`
      // (no principal/authorization required) but still runs behind tenant resolution, per
      // packages/http/src/server.ts's "nothing below runs tenant-less, public routes included".
      handle: async ({ query, context }) => {
        const tenantId = context.tenantId;
        const project = (response: PageResponse) =>
          mapProductPage(
            admin,
            tenantId,
            listedProductsOnly(response),
            { perProduct: LIST_MEDIA, variants: true },
            toProductDto,
          );
        // The controllers below answer a bare `Product[]`; wrap it as one page.
        const asOnePage = (response: PageResponse): PageResponse =>
          response.status < 200 || response.status >= 300
            ? response
            : {
                status: 200,
                body: {
                  items: response.body as readonly Product[],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              };

        if (query.ids !== undefined) {
          const ids = parseProductIds(query.ids) ?? [];
          const response = asOnePage(await admin.publicReads.products.getByIds({ ids, tenantId }));
          if (response.status !== 200) return response;
          // the read is unordered: answer in the order asked
          const found = new Map(
            (response.body as { items: readonly Product[] }).items.map((p) => [p.id.toString(), p]),
          );
          const items = ids.flatMap((id) => {
            const product = found.get(id);
            return product === undefined ? [] : [product];
          });
          return project({ ...response, body: { ...(response.body as object), items } });
        }
        if (query.sort === "newest") {
          return project(
            asOnePage(
              await admin.publicReads.products.listNewest({
                limit: query.first ?? NEWEST_PRODUCTS_DEFAULT,
                tenantId,
              }),
            ),
          );
        }
        // `sort` is the public "newest" shortcut handled above; it must never reach the staff-only explicit sort
        const { sort: _newest, ...listQuery } = query;
        return project(await admin.publicReads.products.list({ ...listQuery, tenantId }));
      },
    }),
    defineRoute({
      method: "GET",
      path: "/public/products/:slug",
      version: 1,
      permission: "products:read",
      public: true,
      summary: "Public: get one sellable (published or unlisted) product by slug",
      schema: { params: slugParams },
      handle: async ({ params, context }) => {
        const response = await admin.publicReads.products.getBySlug({
          ...params,
          tenantId: context.tenantId,
        });
        if (response.status !== 200) return response;
        const product = response.body as Product;
        // Plan 2C-1: published and unlisted open by link; draft/archived/deleted look like a missing slug.
        if (!product.status.isSellable || product.deleted) return PRODUCT_NOT_FOUND_RESPONSE;
        const images = await loadImages(admin, context.tenantId, [product], {
          perProduct: ALL_MEDIA,
          variants: true,
        });
        return { status: 200, body: toProductDto(product, images) };
      },
    }),
    defineRoute({
      method: "GET",
      path: "/public/categories",
      version: 1,
      permission: "categories:read",
      public: true,
      summary: "Public: list categories (cursor pagination)",
      schema: { querystring: pageQuery },
      handle: async ({ query, context }) =>
        mapPage(
          await admin.publicReads.categories.list({ ...query, tenantId: context.tenantId }),
          toCategoryDto,
        ),
    }),
    defineRoute({
      method: "GET",
      path: "/public/collections",
      version: 1,
      permission: "collections:read",
      public: true,
      summary: "Public: list collections (cursor pagination)",
      schema: { querystring: pageQuery },
      handle: async ({ query, context }) =>
        mapPage(
          await admin.publicReads.collections.list({ ...query, tenantId: context.tenantId }),
          toCollectionDto,
        ),
    }),
    defineRoute({
      method: "GET",
      path: "/public/collections/:slug",
      version: 1,
      permission: "collections:read",
      public: true,
      summary: "Public: get one collection by slug",
      schema: { params: slugParams },
      handle: async ({ params, context }) => {
        const response = await admin.publicReads.collections.getBySlug({
          ...params,
          tenantId: context.tenantId,
        });
        if (response.status !== 200) return response;
        return { status: 200, body: toCollectionDto(response.body as Collection) };
      },
    }),
    defineRoute({
      method: "GET",
      path: "/public/collections/:slug/products",
      version: 1,
      permission: "collections:read",
      public: true,
      summary:
        "Public: list a collection's published member products, in curated order (cursor pagination)",
      schema: { params: slugParams, querystring: pageQuery },
      handle: async ({ params, query, context }) =>
        mapProductPage(
          admin,
          context.tenantId,
          await admin.publicReads.collections.listMemberProducts({
            ...params,
            ...query,
            tenantId: context.tenantId,
          }),
          { perProduct: LIST_MEDIA, variants: true },
          toProductDto,
        ),
    }),
    defineRoute({
      method: "GET",
      path: "/public/prices",
      version: 1,
      permission: "pricing:read",
      public: true,
      summary: "Public: list published prices (cursor pagination)",
      schema: { querystring: pageQuery },
      handle: async ({ query, context }) =>
        publishedOnly(
          mapPage(
            await admin.publicReads.prices.list({ ...query, tenantId: context.tenantId }),
            toPriceDto,
          ),
        ),
    }),
    defineRoute({
      method: "GET",
      path: "/public/inventory",
      version: 1,
      permission: "inventory:read",
      public: true,
      summary: "Public: list inventory availability (cursor pagination)",
      schema: { querystring: pageQuery },
      handle: async ({ query, context }) => {
        const activeWarehouseIds = await admin.publicReads.activeWarehouseIds(context.tenantId);
        return mapPage(
          await admin.publicReads.inventory.list({ ...query, tenantId: context.tenantId }),
          (item: InventoryItem) => toInventoryDto(item, activeWarehouseIds),
        );
      },
    }),
  ] as readonly RouteDefinition[];
}
