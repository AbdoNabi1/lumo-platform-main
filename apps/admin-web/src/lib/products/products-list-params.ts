import type { ProductStatusValue, ProductsListQuery, ProductsSort } from "@/lib/api/products";

/**
 * The Products list's URL ⇄ API mapping. Client-safe (the toolbar uses `withProductParams`, the server page
 * and the tabs use the rest) and `import type` only from `lib/api/*`.
 *
 *   ?q=      → `query`        ?status=  → `status`       ?vendor= → `brandId`
 *   ?type=   → `productType`  ?tag=     → `tag`          ?sort=   → `sort` (default `created_desc`, sent explicitly)
 *   ?after=  → `after`        ?stack=   → the "Previous" trail
 *
 * No `status` is the All tab: it lists every non-deleted status, archived included (W3a-D2).
 */
export type ParamValue = string | readonly string[] | undefined;

export interface ProductsSearchParams {
  readonly q?: ParamValue;
  readonly after?: ParamValue;
  readonly stack?: ParamValue;
  readonly status?: ParamValue;
  readonly vendor?: ParamValue;
  readonly type?: ParamValue;
  readonly tag?: ParamValue;
  readonly sort?: ParamValue;
}

export const PRODUCTS_PAGE_SIZE = 20;

/** Shopify's default: newest first. The page sends it explicitly so the API's unsorted default stays for pickers. */
export const DEFAULT_PRODUCTS_SORT: ProductsSort = "created_desc";

export const PRODUCT_STATUS_VALUES: readonly ProductStatusValue[] = [
  "draft",
  "scheduled",
  "published",
  "unlisted",
  "archived",
];

export const PRODUCTS_SORT_VALUES: readonly ProductsSort[] = ["created_desc", "created_asc"];

/** The four tabs; Unlisted and Scheduled are reachable through the Status filter only. */
export type ProductsTab = "all" | "active" | "draft" | "archived";
export const PRODUCTS_TABS: readonly ProductsTab[] = ["all", "active", "draft", "archived"];

const TAB_STATUS: Readonly<Record<ProductsTab, ProductStatusValue | undefined>> = {
  all: undefined,
  active: "published",
  draft: "draft",
  archived: "archived",
};

function single(value: ParamValue): string | undefined {
  const first = typeof value === "string" ? value : value?.[0];
  if (first === undefined) return undefined;
  const trimmed = first.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/** A status the API knows; anything else in the URL is ignored (the All tab). */
export function productsStatusOf(params: ProductsSearchParams): ProductStatusValue | undefined {
  const raw = single(params.status);
  return PRODUCT_STATUS_VALUES.find((status) => status === raw);
}

export function productsSortOf(params: ProductsSearchParams): ProductsSort {
  const raw = single(params.sort);
  return PRODUCTS_SORT_VALUES.find((sort) => sort === raw) ?? DEFAULT_PRODUCTS_SORT;
}

/** The tab a status belongs to, or `null` for Unlisted/Scheduled (no tab of their own). */
export function productsTabOf(status: ProductStatusValue | undefined): ProductsTab | null {
  if (status === undefined) return "all";
  return PRODUCTS_TABS.find((tab) => TAB_STATUS[tab] === status) ?? null;
}

export function productsQueryFrom(
  params: ProductsSearchParams,
  first: number = PRODUCTS_PAGE_SIZE,
): ProductsListQuery {
  const after = single(params.after);
  const query = single(params.q);
  const status = productsStatusOf(params);
  const brandId = single(params.vendor);
  const productType = single(params.type);
  const tag = single(params.tag);
  return {
    first,
    sort: productsSortOf(params),
    ...(after !== undefined ? { after } : {}),
    ...(query !== undefined ? { query } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(brandId !== undefined ? { brandId } : {}),
    ...(productType !== undefined ? { productType } : {}),
    ...(tag !== undefined ? { tag } : {}),
  };
}

/** True when a search or filter narrows the list (sort and paging do not). */
export function hasProductFilters(params: ProductsSearchParams): boolean {
  return (
    single(params.q) !== undefined ||
    productsStatusOf(params) !== undefined ||
    single(params.vendor) !== undefined ||
    single(params.type) !== undefined ||
    single(params.tag) !== undefined
  );
}

/** Joins every parameter that changes the result, so a tab, filter, sort or page change re-suspends. */
export function productsSuspenseKey(params: ProductsSearchParams): string {
  return [
    single(params.q) ?? "",
    productsStatusOf(params) ?? "",
    single(params.vendor) ?? "",
    single(params.type) ?? "",
    single(params.tag) ?? "",
    productsSortOf(params),
    single(params.after) ?? "",
    single(params.stack) ?? "",
  ].join(":");
}

/**
 * The query string after changing filters: every given key is set (an empty value removes it), unrelated
 * parameters stay, and `after` and `stack` are always dropped — a new filter starts on page 1.
 */
export function withProductParams(
  current: string,
  next: Readonly<Record<string, string | undefined>>,
): string {
  const params = new URLSearchParams(current);
  for (const [key, value] of Object.entries(next)) {
    if (value === undefined || value.length === 0) params.delete(key);
    else params.set(key, value);
  }
  params.delete("after");
  params.delete("stack");
  return params.toString();
}

/** A tab's link: search, vendor, type, tag and sort stay, the cursor does not (page 1 of the new tab). */
export function productsTabHref(tab: ProductsTab, params: ProductsSearchParams): string {
  const next = new URLSearchParams();
  const status = TAB_STATUS[tab];
  if (status !== undefined) next.set("status", status);
  const keep: readonly (readonly [string, string | undefined])[] = [
    ["q", single(params.q)],
    ["vendor", single(params.vendor)],
    ["type", single(params.type)],
    ["tag", single(params.tag)],
    ["sort", single(params.sort) === undefined ? undefined : productsSortOf(params)],
  ];
  for (const [key, value] of keep) {
    if (value !== undefined) next.set(key, value);
  }
  const query = next.toString();
  return query.length === 0 ? "/products" : `/products?${query}`;
}
