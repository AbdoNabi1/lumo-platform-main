import {
  isStockAdjustmentReason,
  STOCK_QUANTITY_MAX,
  type StockAdjustmentReason,
} from "@/lib/inventory/stock-adjustment-reasons";
import { getAdminApi, mutateAdminApi, type MutationResult } from "./client";
import { staffLabel } from "@/lib/staff-label";

export type { StockAdjustmentReason } from "@/lib/inventory/stock-adjustment-reasons";

/**
 * T5.5 — the 8 Inventory/Warehouse write routes (`admin-routes.ts` lines ~1503-1581). Every one of
 * them delegates through `InventoryAdminController`/its own `warehouse` dep
 * (`apps/admin/src/interfaces/inventory.admin-controller.ts`) straight to `present(await
 * useCase.execute(input), status)` (`services/inventory/src/interfaces/inventory.controller.ts`,
 * `warehouse.controller.ts`) — no DTO mapping step anywhere in the chain. Same `isUnknown` pattern
 * `lib/api/products.ts`'s T5.1 write functions and `lib/api/fulfillment.ts`'s T5.4 write functions
 * already use for the identical shape: every function below reads nothing off the response body,
 * only that the call succeeded. Callers `revalidatePath` the screens that read this data afterwards
 * (`ProductInventoryCard`, via `fetchProductInventory` in this same directory), never trusting this
 * response for anything beyond "did it succeed."
 *
 * Plan 2B-1 added `GET /warehouses` (see {@link fetchWarehouses}), so a screen can now offer a
 * warehouse picker by name; the `warehouseId` parameters below are still plain strings on the wire.
 */
function isUnknown(_value: unknown): _value is unknown {
  return true;
}

/** One stock location (`GET /warehouses`, Plan 2B-1). */
export interface WarehouseDto {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly status: string;
}

interface WarehousesPageDto {
  readonly items: readonly WarehouseDto[];
}

function isWarehousesPageDto(value: unknown): value is WarehousesPageDto {
  return (
    typeof value === "object" &&
    value !== null &&
    Array.isArray((value as { items?: unknown }).items)
  );
}

export type FetchWarehousesResult =
  | { readonly outcome: "ok"; readonly items: readonly WarehouseDto[] }
  | { readonly outcome: "unauthorized" }
  | { readonly outcome: "error"; readonly message: string };

/** `GET /warehouses?first=100` (`inventory:read`) — the tenant's stock locations, by name. */
export async function fetchWarehouses(): Promise<FetchWarehousesResult> {
  const result = await getAdminApi("/api/v1/warehouses?first=100", isWarehousesPageDto);
  if (result.outcome === "ok") return { outcome: "ok", items: result.data.items };
  if (result.outcome === "unauthorized") return { outcome: "unauthorized" };
  return {
    outcome: "error",
    message: result.outcome === "not_found" ? "Not found" : result.message,
  };
}

export interface ReceiveStockInput {
  readonly productId: string;
  /** Plan 2B-1: the variant whose stock this is; absent = the product's only row (legacy). */
  readonly variantId?: string;
  readonly warehouseId: string;
  readonly quantity: number;
  /** Why the stock arrived; the API defaults it to `received`. */
  readonly reason?: StockAdjustmentReason;
  readonly note?: string;
}

/** `POST /inventory/receive` (`idempotent: true`, `inventory:receive`). */
export function receiveStock(
  input: ReceiveStockInput,
  idempotencyKey: string,
): Promise<MutationResult<ReceiveStockOutputDto>> {
  return mutateAdminApi(
    "/api/v1/inventory/receive",
    { method: "POST", body: input, idempotencyKey },
    isReceiveStockOutputDto,
  );
}

interface AdjustStockBase {
  readonly productId: string;
  /** The variant whose stock this is. Required on a product with more than one variant (422 otherwise). */
  readonly variantId?: string;
  readonly warehouseId: string;
  readonly reason?: StockAdjustmentReason;
  readonly note?: string;
}

/**
 * Exactly ONE of `onHand` (Set on hand to), `available` (Set available to) or `delta` (Adjust by) —
 * the API refuses zero or several, and never takes a `mode` field. Compile-time XOR so
 * `{ onHand, delta }` does not type-check.
 */
export type AdjustStockInput = AdjustStockBase &
  (
    | { readonly onHand: number; readonly available?: never; readonly delta?: never }
    | { readonly available: number; readonly onHand?: never; readonly delta?: never }
    | { readonly delta: number; readonly onHand?: never; readonly available?: never }
  );

/** `POST /inventory/adjust` (`idempotent: true`, `inventory:adjust`). */
export function adjustStock(
  input: AdjustStockInput,
  idempotencyKey: string,
): Promise<MutationResult<AdjustInventoryOutputDto>> {
  return mutateAdminApi(
    "/api/v1/inventory/adjust",
    { method: "POST", body: input, idempotencyKey },
    isAdjustInventoryOutputDto,
  );
}

export interface ReserveStockInput {
  readonly productId: string;
  readonly warehouseId: string;
  readonly quantity: number;
  readonly reference: string;
}

/**
 * `POST /inventory/reserve` (`idempotent: false`, `inventory:reserve`). `mutateAdminApi` always
 * sends the `Idempotency-Key` header when a key is passed, regardless of the route's own
 * `idempotent` flag (see `lib/api/client.ts`) — the caller still mints exactly one key per submit
 * per this app's own rule; the backend simply won't dedupe replays by it for this route.
 */
export function reserveStock(
  input: ReserveStockInput,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    "/api/v1/inventory/reserve",
    { method: "POST", body: input, idempotencyKey },
    isUnknown,
  );
}

export interface ReleaseReservationInput {
  readonly productId: string;
  readonly warehouseId: string;
  readonly reservationId: string;
}

/** `POST /inventory/release` (`idempotent: true`, `inventory:release`). */
export function releaseReservation(
  input: ReleaseReservationInput,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    "/api/v1/inventory/release",
    { method: "POST", body: input, idempotencyKey },
    isUnknown,
  );
}

export interface CommitReservationInput {
  readonly productId: string;
  readonly warehouseId: string;
  readonly reservationId: string;
}

/** `POST /inventory/commit` (`idempotent: true`, `inventory:commit`). */
export function commitReservation(
  input: CommitReservationInput,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    "/api/v1/inventory/commit",
    { method: "POST", body: input, idempotencyKey },
    isUnknown,
  );
}

export interface TransferStockInput {
  readonly productId: string;
  readonly sourceWarehouseId: string;
  readonly destinationWarehouseId: string;
  readonly quantity: number;
}

/**
 * `POST /inventory/transfer` (`idempotent: false`, `inventory:transfer`). Same `Idempotency-Key`
 * note as `reserveStock` above.
 */
export function transferStock(
  input: TransferStockInput,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    "/api/v1/inventory/transfer",
    { method: "POST", body: input, idempotencyKey },
    isUnknown,
  );
}

export interface RegisterWarehouseInput {
  readonly code: string;
  readonly name: string;
}

/** `POST /warehouses` (`idempotent: true`, `warehouse:register`). */
export function registerWarehouse(
  input: RegisterWarehouseInput,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    "/api/v1/warehouses",
    { method: "POST", body: input, idempotencyKey },
    isUnknown,
  );
}

/** `POST /warehouses/:warehouseId/deactivate` (`idempotent: true`, `warehouse:deactivate`, no body). */
export function deactivateWarehouse(
  warehouseId: string,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    `/api/v1/warehouses/${encodeURIComponent(warehouseId)}/deactivate`,
    { method: "POST", idempotencyKey },
    isUnknown,
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Wave 3a-2 / T5 — the Inventory page reads (`GET /inventory/levels`, `GET /inventory/adjustments`).
// Both are `inventory:read` only. A read that fails or comes back malformed is an `error` outcome: the page
// renders an error state, never editable zeros.
// ---------------------------------------------------------------------------------------------------------------

export type ProductStatusValue = "draft" | "scheduled" | "published" | "unlisted" | "archived";

export interface StockLevelCellDto {
  readonly itemId: string;
  readonly warehouseId: string;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}

export interface StockTotalsDto {
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}

/** One variant of a product with its stock per location. */
export interface VariantStockRowDto {
  readonly productId: string;
  readonly variantId: string;
  readonly productTitle: string;
  readonly variantTitle: string | null;
  readonly sku: string;
  readonly imageUrl: string | null;
  readonly tracksInventory: boolean;
  readonly inventoryPolicy: "deny" | "continue";
  readonly productStatus: ProductStatusValue;
  /** The in-scope locations that HAVE a row; a tracked variant with no cell at a location is editable 0. */
  readonly levels: readonly StockLevelCellDto[];
  /** Σ over in-scope ACTIVE locations; null when the variant is not tracked. */
  readonly totals: StockTotalsDto | null;
}

/** Stock of a multi-variant product that belongs to no variant: shown read-only, never edited. */
export interface UnassignedStockLevelDto {
  readonly itemId: string;
  readonly productId: string;
  readonly warehouseId: string;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}

export interface StockLocationDto {
  readonly id: string;
  readonly name: string;
  readonly status: "active" | "inactive";
}

export interface StockPageInfoDto {
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
}

export interface StockLevelsPageDto {
  readonly items: readonly VariantStockRowDto[];
  readonly unassignedLevels: readonly UnassignedStockLevelDto[];
  readonly locations: readonly StockLocationDto[];
  readonly pageInfo: StockPageInfoDto;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStockLevelCellDto(value: unknown): value is StockLevelCellDto {
  return (
    isRecord(value) &&
    typeof value["itemId"] === "string" &&
    typeof value["warehouseId"] === "string" &&
    isCount(value["onHand"]) &&
    isCount(value["reserved"]) &&
    isCount(value["available"])
  );
}

function isStockTotalsDto(value: unknown): value is StockTotalsDto {
  return (
    isRecord(value) &&
    isCount(value["onHand"]) &&
    isCount(value["reserved"]) &&
    isCount(value["available"])
  );
}

const PRODUCT_STATUSES: readonly string[] = [
  "draft",
  "scheduled",
  "published",
  "unlisted",
  "archived",
];

function isVariantStockRowDto(value: unknown): value is VariantStockRowDto {
  return (
    isRecord(value) &&
    typeof value["productId"] === "string" &&
    typeof value["variantId"] === "string" &&
    typeof value["productTitle"] === "string" &&
    (value["variantTitle"] === null || typeof value["variantTitle"] === "string") &&
    typeof value["sku"] === "string" &&
    (value["imageUrl"] === null || typeof value["imageUrl"] === "string") &&
    typeof value["tracksInventory"] === "boolean" &&
    (value["inventoryPolicy"] === "deny" || value["inventoryPolicy"] === "continue") &&
    typeof value["productStatus"] === "string" &&
    PRODUCT_STATUSES.includes(value["productStatus"]) &&
    Array.isArray(value["levels"]) &&
    value["levels"].every(isStockLevelCellDto) &&
    (value["totals"] === null || isStockTotalsDto(value["totals"]))
  );
}

function isUnassignedStockLevelDto(value: unknown): value is UnassignedStockLevelDto {
  return (
    isRecord(value) &&
    typeof value["itemId"] === "string" &&
    typeof value["productId"] === "string" &&
    typeof value["warehouseId"] === "string" &&
    isCount(value["onHand"]) &&
    isCount(value["reserved"]) &&
    isCount(value["available"])
  );
}

function isStockLocationDto(value: unknown): value is StockLocationDto {
  return (
    isRecord(value) &&
    typeof value["id"] === "string" &&
    typeof value["name"] === "string" &&
    (value["status"] === "active" || value["status"] === "inactive")
  );
}

function isStockPageInfoDto(value: unknown): value is StockPageInfoDto {
  return (
    isRecord(value) &&
    typeof value["hasNextPage"] === "boolean" &&
    (value["endCursor"] === null || typeof value["endCursor"] === "string")
  );
}

function isStockLevelsPageDto(value: unknown): value is StockLevelsPageDto {
  return (
    isRecord(value) &&
    Array.isArray(value["items"]) &&
    value["items"].every(isVariantStockRowDto) &&
    Array.isArray(value["unassignedLevels"]) &&
    value["unassignedLevels"].every(isUnassignedStockLevelDto) &&
    Array.isArray(value["locations"]) &&
    value["locations"].every(isStockLocationDto) &&
    isStockPageInfoDto(value["pageInfo"])
  );
}

export interface StockLevelsQuery {
  readonly first?: number;
  readonly after?: string;
  readonly query?: string;
  readonly warehouseId?: string;
  /** Only `true` is ever sent; unchecked omits the parameter. */
  readonly tracked?: true;
}

export type FetchStockLevelsResult =
  | ({ readonly outcome: "ok" } & StockLevelsPageDto)
  | { readonly outcome: "unauthorized" }
  | { readonly outcome: "error"; readonly message: string; readonly status?: number };

/** `GET /inventory/levels` (`inventory:read`): variants × locations, searchable, keyset-paged. */
export async function fetchStockLevels(query: StockLevelsQuery): Promise<FetchStockLevelsResult> {
  const params = new URLSearchParams();
  if (query.first !== undefined) params.set("first", String(query.first));
  if (query.after !== undefined) params.set("after", query.after);
  if (query.query !== undefined) params.set("query", query.query);
  if (query.warehouseId !== undefined) params.set("warehouseId", query.warehouseId);
  if (query.tracked === true) params.set("tracked", "true");

  const suffix = params.toString().length === 0 ? "" : `?${params.toString()}`;
  const result = await getAdminApi(`/api/v1/inventory/levels${suffix}`, isStockLevelsPageDto);
  if (result.outcome === "ok") return { outcome: "ok", ...result.data };
  if (result.outcome === "unauthorized") return { outcome: "unauthorized" };
  if (result.outcome === "not_found")
    return { outcome: "error", message: "Not found", status: 404 };
  return {
    outcome: "error",
    message: result.message,
    ...(result.status !== undefined ? { status: result.status } : {}),
  };
}

/**
 * `order_shipment` (wave 3b-1b) is a SYSTEM row: stock left On hand because an order was marked as shipped.
 * The API only returns it when asked (`includeOrderShipments`), so an older API never sends it.
 * `order_return` (wave 3b-1b-3) is stock an accepted return put back, by the staff member who accepted it; asked for on
 * its own with `includeOrderReturns`. `order_refund` (wave 3b-2b-2) is stock a paid refund put back: `includeOrderRefunds`.
 */
export type StockAdjustmentKind =
  | "receive"
  | "adjust"
  | "transfer_out"
  | "transfer_in"
  | "order_shipment"
  | "order_return"
  | "order_refund";

/** One row of a stock history. `actorLabel` is a display name or null — never an id or an email. */
export interface InventoryAdjustmentDto {
  readonly id: string;
  readonly createdAt: string;
  readonly kind: StockAdjustmentKind;
  readonly reason: StockAdjustmentReason;
  readonly delta: number;
  readonly onHandAfter: number;
  readonly reservedAfter: number;
  readonly warehouseId: string;
  readonly productId: string;
  readonly variantId: string | null;
  readonly note: string | null;
  readonly actorLabel: string | null;
  /** System rows only, and absent from an older API: the order whose dispatch took, or whose return gave back. */
  readonly orderRef?: string;
  readonly fulfillmentOrderId?: string;
  /** `order_return` rows only. */
  readonly returnRequestId?: string;
  /** `order_refund` rows only. */
  readonly refundRequestId?: string;
  /** The order's number as the shop shows it; absent when it could not be resolved (never invented). */
  readonly orderNumber?: string;
}

interface InventoryAdjustmentsPageDto {
  readonly items: readonly InventoryAdjustmentDto[];
  readonly pageInfo: StockPageInfoDto;
}

const ADJUSTMENT_KINDS: readonly string[] = [
  "receive",
  "adjust",
  "transfer_out",
  "transfer_in",
  "order_shipment",
  "order_return",
  "order_refund",
];

/** Absent (an older API, or any staff row) or a string — anything else is a malformed row. */
function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isInventoryAdjustmentDto(value: unknown): value is InventoryAdjustmentDto {
  return (
    isRecord(value) &&
    typeof value["id"] === "string" &&
    typeof value["createdAt"] === "string" &&
    typeof value["kind"] === "string" &&
    ADJUSTMENT_KINDS.includes(value["kind"]) &&
    isStockAdjustmentReason(value["reason"]) &&
    isCount(value["delta"]) &&
    isCount(value["onHandAfter"]) &&
    isCount(value["reservedAfter"]) &&
    typeof value["warehouseId"] === "string" &&
    typeof value["productId"] === "string" &&
    (value["variantId"] === null || typeof value["variantId"] === "string") &&
    (value["note"] === null || typeof value["note"] === "string") &&
    (value["actorLabel"] === null || typeof value["actorLabel"] === "string") &&
    isOptionalString(value["orderRef"]) &&
    isOptionalString(value["fulfillmentOrderId"]) &&
    isOptionalString(value["returnRequestId"]) &&
    isOptionalString(value["refundRequestId"]) &&
    isOptionalString(value["orderNumber"])
  );
}

function isInventoryAdjustmentsPageDto(value: unknown): value is InventoryAdjustmentsPageDto {
  return (
    isRecord(value) &&
    Array.isArray(value["items"]) &&
    value["items"].every(isInventoryAdjustmentDto) &&
    isStockPageInfoDto(value["pageInfo"])
  );
}

export interface AdjustmentsQuery {
  readonly productId?: string;
  readonly variantId?: string;
  readonly warehouseId?: string;
  readonly first?: number;
  readonly after?: string;
  /** Opt in to the system shipped-order rows (wave 3b-1b). Sent only when `true`; an older API ignores it. */
  readonly includeOrderShipments?: boolean;
  /** Opt in to the returned-stock rows (wave 3b-1b-3), whatever is asked of shipments. */
  readonly includeOrderReturns?: boolean;
  /** Opt in to the rows of stock a refund put back (wave 3b-2b-2). */
  readonly includeOrderRefunds?: boolean;
}

export type FetchAdjustmentsResult =
  | {
      readonly outcome: "ok";
      readonly items: readonly InventoryAdjustmentDto[];
      readonly pageInfo: StockPageInfoDto;
    }
  | { readonly outcome: "unauthorized" }
  | { readonly outcome: "error"; readonly message: string };

/** `GET /inventory/adjustments` (`inventory:read`): the staff stock history, newest first. */
export async function fetchAdjustments(query: AdjustmentsQuery): Promise<FetchAdjustmentsResult> {
  const params = new URLSearchParams();
  if (query.productId !== undefined) params.set("productId", query.productId);
  if (query.variantId !== undefined) params.set("variantId", query.variantId);
  if (query.warehouseId !== undefined) params.set("warehouseId", query.warehouseId);
  if (query.first !== undefined) params.set("first", String(query.first));
  if (query.after !== undefined) params.set("after", query.after);
  if (query.includeOrderShipments === true) params.set("includeOrderShipments", "true");
  if (query.includeOrderReturns === true) params.set("includeOrderReturns", "true");
  if (query.includeOrderRefunds === true) params.set("includeOrderRefunds", "true");

  const suffix = params.toString().length === 0 ? "" : `?${params.toString()}`;
  const result = await getAdminApi(
    `/api/v1/inventory/adjustments${suffix}`,
    isInventoryAdjustmentsPageDto,
  );
  if (result.outcome === "ok") {
    // here, on the server side: an older API's email or blank never reaches the browser
    const items = result.data.items.map((item) => ({
      ...item,
      actorLabel: staffLabel(item.actorLabel),
    }));
    return { outcome: "ok", items, pageInfo: result.data.pageInfo };
  }
  if (result.outcome === "unauthorized") return { outcome: "unauthorized" };
  return {
    outcome: "error",
    message: result.outcome === "not_found" ? "Not found" : result.message,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Wave 3a-2 / T6 (R12-A) — the REAL success bodies of the two stock writes. A 2xx whose body is not one of the
// documented shapes is an `error` outcome (unknown to the caller), never "saved": an HTTP 200 alone proves
// nothing about what was written.
// ---------------------------------------------------------------------------------------------------------------

interface StockLevelsOutputDto {
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}

/** `POST /inventory/receive` success: the new levels, the item, and the history row (null without an actor). */
export interface ReceiveStockOutputDto extends StockLevelsOutputDto {
  readonly outcome: "received";
  readonly itemId: string;
  readonly historyId: string | null;
}

/** `POST /inventory/adjust` success: `noop` (computed change 0) carries no history and may carry no item. */
export type AdjustInventoryOutputDto = StockLevelsOutputDto &
  (
    | {
        readonly outcome: "adjusted" | "created";
        readonly itemId: string;
        readonly historyId: string | null;
      }
    | { readonly outcome: "noop"; readonly itemId: string | null; readonly historyId: null }
  );

function isQuantity(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= STOCK_QUANTITY_MAX
  );
}

/** onHand, reserved and available: whole numbers within the bound, 0 ≤ reserved ≤ onHand, available = onHand − reserved. */
function hasValidLevels(value: Record<string, unknown>): boolean {
  const { onHand, reserved, available } = value;
  return (
    isQuantity(onHand) &&
    isQuantity(reserved) &&
    isQuantity(available) &&
    reserved <= onHand &&
    available === onHand - reserved
  );
}

function isNonEmptyId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function isReceiveStockOutputDto(value: unknown): value is ReceiveStockOutputDto {
  return (
    isRecord(value) &&
    value["outcome"] === "received" &&
    isNonEmptyId(value["itemId"]) &&
    (value["historyId"] === null || isNonEmptyId(value["historyId"])) &&
    hasValidLevels(value)
  );
}

export function isAdjustInventoryOutputDto(value: unknown): value is AdjustInventoryOutputDto {
  if (!isRecord(value) || !hasValidLevels(value)) return false;
  if (value["outcome"] === "adjusted" || value["outcome"] === "created") {
    return (
      isNonEmptyId(value["itemId"]) &&
      (value["historyId"] === null || isNonEmptyId(value["historyId"]))
    );
  }
  if (value["outcome"] === "noop") {
    return (
      (value["itemId"] === null || isNonEmptyId(value["itemId"])) && value["historyId"] === null
    );
  }
  return false;
}
