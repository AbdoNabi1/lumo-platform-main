import type { StockLevelsQuery } from "@/lib/api/inventory";

/**
 * The Inventory page's URL ⇄ API mapping. Client-safe (the toolbar and pagination use `withParams`, the
 * server page uses the rest) and `import type` only from `lib/api/*`.
 *
 *   ?q=         → `query`        ?location= → `warehouseId`     ?tracked=true → `tracked=true`
 *   ?after=     → `after` (the last variant id of the previous page)   ?stack= → the "Previous" trail
 */
export interface InventorySearchParams {
  readonly q?: string | readonly string[];
  readonly location?: string | readonly string[];
  readonly after?: string | readonly string[];
  readonly stack?: string | readonly string[];
  readonly tracked?: string | readonly string[];
}

/** Rows per page (the API's default and a comfortable table height). */
export const STOCK_LEVELS_PAGE_SIZE = 50;

function single(value: string | readonly string[] | undefined): string | undefined {
  const first = typeof value === "string" ? value : value?.[0];
  if (first === undefined) return undefined;
  const trimmed = first.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

/** The chosen location id, or null for "All locations". */
export function selectedLocationOf(params: InventorySearchParams): string | null {
  return single(params.location) ?? null;
}

export function isTrackedOnly(params: InventorySearchParams): boolean {
  return single(params.tracked) === "true";
}

export function stockLevelsQueryFrom(
  params: InventorySearchParams,
  first: number = STOCK_LEVELS_PAGE_SIZE,
): StockLevelsQuery {
  const query = single(params.q);
  const warehouseId = single(params.location);
  const after = single(params.after);
  return {
    first,
    ...(after !== undefined ? { after } : {}),
    ...(query !== undefined ? { query } : {}),
    ...(warehouseId !== undefined ? { warehouseId } : {}),
    ...(isTrackedOnly(params) ? { tracked: true as const } : {}),
  };
}

/** True when a search, location or tracked filter narrows the list (the empty-library state needs none). */
export function hasStockFilters(params: InventorySearchParams): boolean {
  return (
    single(params.q) !== undefined || single(params.location) !== undefined || isTrackedOnly(params)
  );
}

/** Joins every parameter that changes the result, so a filter, page or location change re-suspends. */
export function stockLevelsSuspenseKey(params: InventorySearchParams): string {
  return [
    single(params.q) ?? "",
    single(params.location) ?? "",
    isTrackedOnly(params) ? "tracked" : "",
    single(params.after) ?? "",
    single(params.stack) ?? "",
  ].join(":");
}

/**
 * The query string after changing filters: every given key is set (an empty value removes it), unrelated
 * parameters stay, and `after` and `stack` are always dropped — a new filter starts on page 1.
 */
export function withParams(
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
