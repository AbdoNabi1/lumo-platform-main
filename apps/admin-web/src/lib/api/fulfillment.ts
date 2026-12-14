import { UNEXPECTED_CREATE_RESPONSE } from "@/lib/fulfillment/create-errors";
import { getAdminApi, mutateAdminApi, type MutationResult } from "./client";

export interface FulfillmentItemDto {
  readonly productRef: string;
  readonly quantity: number;
  /** Wave 3b-1b, optional on the wire: the order line this item fulfils; absent on older fulfillments and from an older API. */
  readonly orderItemRef?: string;
  /** Wave 3b-1b, optional on the wire: the variant that line sold; absent when none was recorded. */
  readonly variantRef?: string;
}

export type FulfillmentQuantityClass =
  "delivered" | "shipped" | "allocated" | "released" | "unknown";

export interface FulfillmentDetailDto {
  readonly id: string;
  readonly orderRef: string;
  readonly status: string;
  readonly items: readonly FulfillmentItemDto[];
  /** The carrier's key, or — for a hand-off the merchant recorded themself — the carrier name they typed. */
  readonly carrier: string | null;
  readonly carrierShipmentId: string | null;
  readonly trackingNumber: string | null;
  /** Wave 3b-1b, optional on the wire (absent from an older API): the manual hand-off's tracking link. */
  readonly trackingUrl?: string | null;
  /** Wave 3b-1b, optional on the wire (absent from an older API, null on older fulfillments): when it was marked shipped. */
  readonly dispatchedAt?: string | null;
  readonly deliveredAt: string | null;
  /**
   * Wave 3b-1b-2, optional on the wire (absent from an older API): what this fulfilment's quantities honestly
   * are — shipped (or closed with dispatch evidence), still allocated work, released, or unknown. The card prints
   * the label for it; the browser never re-derives it from `status`.
   */
  readonly quantityClass?: FulfillmentQuantityClass;
  readonly packages: readonly {
    readonly reference: string;
    readonly itemRefs: readonly string[];
    readonly weightGrams: number;
  }[];
}

function isFulfillmentDetailDto(value: unknown): value is FulfillmentDetailDto {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    Array.isArray((value as { items?: unknown }).items)
  );
}

export type FetchFulfillmentResult =
  | { readonly outcome: "ok"; readonly fulfillment: FulfillmentDetailDto }
  | { readonly outcome: "unauthorized" }
  | { readonly outcome: "not_found" }
  | { readonly outcome: "error"; readonly message: string };

/**
 * Fetches the NEWEST fulfillment order opened for an order, if any (the singular legacy read). Wave 3b-1b-2:
 * it exists for an old API that has no list/by-id route and for the legacy-only code paths; every new screen
 * reads the collection (`fetchFulfillmentsByOrder`) or one id (`fetchFulfillmentById`).
 */
export async function fetchFulfillmentByOrder(orderId: string): Promise<FetchFulfillmentResult> {
  const result = await getAdminApi(
    `/api/v1/orders/${encodeURIComponent(orderId)}/fulfillment`,
    isFulfillmentDetailDto,
  );
  if (result.outcome === "ok") {
    return { outcome: "ok", fulfillment: result.data };
  }
  if (result.outcome === "error") {
    return { outcome: "error", message: result.message };
  }
  return result;
}

function isFulfillmentListBody(
  value: unknown,
): value is { readonly items: FulfillmentDetailDto[] } {
  if (typeof value !== "object" || value === null) return false;
  const items = (value as { items?: unknown }).items;
  return Array.isArray(items) && items.every(isFulfillmentDetailDto);
}

export type FetchFulfillmentsResult =
  | { readonly outcome: "ok"; readonly fulfillments: readonly FulfillmentDetailDto[] }
  | { readonly outcome: "unauthorized"; readonly status?: number }
  /**
   * The route is not there (an old API answers 404). It is NEVER an empty list: an empty collection is `ok` with
   * `[]`, and a caller treats `not_found` as "unsupported / unknown" and takes the legacy singular flow.
   */
  | { readonly outcome: "not_found" }
  | { readonly outcome: "error"; readonly message: string };

/**
 * Every fulfillment order of an order, oldest first (`GET /orders/:orderId/fulfillments`, `fulfillment:read`,
 * wave 3b-1b-2). `ok` with `[]` is a successful empty collection and nothing else: a 403 comes back as
 * `unauthorized` with `status: 403`, a 404 as `not_found` and a failed read as `error`, so no failure ever
 * reads as "no fulfilments".
 */
export async function fetchFulfillmentsByOrder(orderId: string): Promise<FetchFulfillmentsResult> {
  const result = await getAdminApi(
    `/api/v1/orders/${encodeURIComponent(orderId)}/fulfillments`,
    isFulfillmentListBody,
    { reportForbidden: true },
  );
  if (result.outcome === "ok") return { outcome: "ok", fulfillments: result.data.items };
  if (result.outcome === "error") return { outcome: "error", message: result.message };
  return result;
}

export type FetchFulfillmentByIdResult =
  | { readonly outcome: "ok"; readonly fulfillment: FulfillmentDetailDto }
  | { readonly outcome: "unauthorized"; readonly status?: number }
  | { readonly outcome: "not_found" }
  | { readonly outcome: "error"; readonly message: string };

/** One fulfillment order by id (`GET /fulfillments/:fulfillmentOrderId`, `fulfillment:read`, wave 3b-1b-2). */
export async function fetchFulfillmentById(
  fulfillmentOrderId: string,
): Promise<FetchFulfillmentByIdResult> {
  const result = await getAdminApi(
    `/api/v1/fulfillments/${encodeURIComponent(fulfillmentOrderId)}`,
    isFulfillmentDetailDto,
    { reportForbidden: true },
  );
  if (result.outcome === "ok") return { outcome: "ok", fulfillment: result.data };
  if (result.outcome === "error") return { outcome: "error", message: result.message };
  return result;
}

/**
 * T5.4 — the 5 fulfillment write routes below (`fulfillment-routes.ts`). None of their handlers
 * map the response through a DTO (each is a plain `return admin.fulfillment.<x>(...)` — only
 * `getByOrder` above calls `toFulfillmentDetailDto`), so exactly like `returns.ts`'s non-DTO write
 * functions, every one of these reads nothing off the response body — `isUnknown` only checks the
 * call succeeded. Callers `revalidatePath` the fulfillment detail page afterwards, which re-fetches
 * the real, DTO-mapped state via `fetchFulfillmentByOrder`.
 */
function isUnknown(_value: unknown): _value is unknown {
  return true;
}

function fulfillmentPath(fulfillmentOrderId: string, suffix: string): string {
  return `/api/v1/fulfillments/${encodeURIComponent(fulfillmentOrderId)}${suffix}`;
}

export interface CreateFulfillmentItemInput {
  readonly productRef: string;
  readonly quantity: number;
  /**
   * Wave 3b-1b (R4): the order line (`OrderDetailItemDto.id`) this item fulfils. The API validates it against
   * the tenant's order and, once the stock commit looks the line up, it is what binds the shipment to the right
   * stock row. Optional on the wire — an API that predates the refs ignores it.
   */
  readonly orderItemRef?: string;
  /** Wave 3b-1b (R4): the variant that line sold (`OrderDetailItemDto.variantRef`), only when the order recorded one. */
  readonly variantRef?: string;
}

export interface CreateFulfillmentInput {
  readonly orderRef: string;
  readonly items: readonly CreateFulfillmentItemInput[];
}

/** `POST /fulfillments` answers 201 `{ fulfillmentOrderId, status }` (wave 3b-1b-2: now a contract). */
export interface CreateFulfillmentResult {
  readonly fulfillmentOrderId: string;
  readonly status: string;
}

/**
 * Opens a fulfillment order for an order's items (`POST /fulfillments`, `idempotent: true`,
 * `fulfillment:create`) and returns the created id, so the caller navigates to exactly that fulfilment —
 * never to "the newest". A 2xx whose body carries no id is an explicit `error` carrying
 * `UNEXPECTED_CREATE_RESPONSE`, not success: a write may have happened, so the caller revalidates, but it
 * must not report success or guess a target.
 */
export async function createFulfillment(
  input: CreateFulfillmentInput,
  idempotencyKey: string,
): Promise<MutationResult<CreateFulfillmentResult>> {
  const result = await mutateAdminApi(
    "/api/v1/fulfillments",
    { method: "POST", body: input, idempotencyKey },
    isUnknown,
  );
  if (result.outcome !== "ok") return result;
  const body = result.data as { readonly fulfillmentOrderId?: unknown; readonly status?: unknown };
  if (typeof body?.fulfillmentOrderId !== "string" || body.fulfillmentOrderId.length === 0) {
    return { outcome: "error", message: UNEXPECTED_CREATE_RESPONSE };
  }
  return {
    outcome: "ok",
    data: {
      fulfillmentOrderId: body.fulfillmentOrderId,
      status: typeof body.status === "string" ? body.status : "",
    },
  };
}

/**
 * Advances a fulfillment order to any status its current status's transition table allows (`POST
 * /fulfillments/:fulfillmentOrderId/transitions`, `idempotent: true`, `fulfillment:advance`) — the
 * fallback for the transition targets with no dedicated action
 * (`lib/fulfillment-lifecycle.ts`'s `advanceableFulfillmentStatusesFrom`).
 */
export function advanceFulfillment(
  fulfillmentOrderId: string,
  toStatus: string,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    fulfillmentPath(fulfillmentOrderId, "/transitions"),
    { method: "POST", body: { toStatus }, idempotencyKey },
    isUnknown,
  );
}

/**
 * Requests a stock reservation via the InventoryPort (`POST
 * /fulfillments/:fulfillmentOrderId/reserve`, `idempotent: false`, `fulfillment:reserve`).
 * `mutateAdminApi` always sends the `Idempotency-Key` header when a key is passed, regardless of
 * the route's own `idempotent` flag (see `lib/api/client.ts`) — the caller still mints exactly one
 * key per submit per this app's own rule; the backend simply won't dedupe replays by it for this
 * route.
 */
export function reserveFulfillment(
  fulfillmentOrderId: string,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    fulfillmentPath(fulfillmentOrderId, "/reserve"),
    { method: "POST", idempotencyKey },
    isUnknown,
  );
}

export interface MarkFulfillmentShippedInput {
  readonly carrierName?: string;
  readonly trackingNumber?: string;
  readonly trackingUrl?: string;
}

/**
 * Records that the merchant handed the parcel over themself (`POST
 * /fulfillments/:fulfillmentOrderId/mark-shipped`, `fulfillment:ship`, wave 3b-1b). No carrier is
 * contacted and nothing is generated: the three optional facts are stored exactly as sent. The API
 * refuses with a 409 whose `code` is one of `SHIPMENT_PROVIDER_UNAVAILABLE`, `CARRIER_MANAGED`,
 * `ALREADY_SHIPPED`, `FULFILLMENT_NOT_SHIPPABLE`, `PAYMENT_REFUNDED`, `ORDER_NOT_OPEN` (it arrives as a
 * `conflict` outcome carrying `code`). An API that predates the route answers 404, which is `not_found`
 * — never `ok`. Success is a 2xx only; the caller revalidates the screens that show the status.
 *
 * This replaces the old generic "Request shipment" (`POST /fulfillments/:id/shipments`), which now only
 * answers 409 `SHIPMENT_PROVIDER_UNAVAILABLE` and has no client here any more.
 */
export function markFulfillmentShipped(
  fulfillmentOrderId: string,
  input: MarkFulfillmentShippedInput,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    fulfillmentPath(fulfillmentOrderId, "/mark-shipped"),
    { method: "POST", body: input, idempotencyKey },
    isUnknown,
  );
}

export interface RecordFulfillmentWebhookInput {
  readonly carrier: string;
  readonly eventId: string;
  readonly kind: string;
}

/**
 * Records a carrier webhook (replay-safe) (`POST /fulfillments/:fulfillmentOrderId/webhook`,
 * `idempotent: false`, `fulfillment:record_webhook`). Same `Idempotency-Key` note as
 * `reserveFulfillment` above.
 */
export function recordFulfillmentWebhook(
  fulfillmentOrderId: string,
  input: RecordFulfillmentWebhookInput,
  idempotencyKey: string,
): Promise<MutationResult<unknown>> {
  return mutateAdminApi(
    fulfillmentPath(fulfillmentOrderId, "/webhook"),
    { method: "POST", body: input, idempotencyKey },
    isUnknown,
  );
}
