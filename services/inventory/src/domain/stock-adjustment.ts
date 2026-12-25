/**
 * Wave 3a-2 (T2): the business vocabulary of a staff stock change — why it happened (`StockAdjustmentReason`),
 * what movement it was (`StockAdjustmentKind`) and the rows the append-only history stores.
 *
 * `StockAdjustmentKind` is NOT the `InventoryAdjusted` event's `reason` (the movement kind carried by
 * `events/inventory-adjusted.event.ts`, `"received" | "adjusted" | …`): that payload is frozen for the finance
 * consumer. Domain purity: nothing but standard TypeScript here.
 */
export const STOCK_ADJUSTMENT_REASONS = [
  "correction",
  "count",
  "received",
  "return_restock",
  "damaged",
  "theft_or_loss",
  "promotion_or_donation",
] as const;
export type StockAdjustmentReason = (typeof STOCK_ADJUSTMENT_REASONS)[number];

export function isStockAdjustmentReason(value: unknown): value is StockAdjustmentReason {
  return (
    typeof value === "string" && (STOCK_ADJUSTMENT_REASONS as readonly string[]).includes(value)
  );
}

const UUID_ANY_CASE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const STOCK_NOTE_MAX_LENGTH = 200;
/** Postgres INTEGER ceiling: reject at the boundary instead of a 500 from the database. */
export const STOCK_QUANTITY_MAX = 2_147_483_647;

/**
 * The movement a ledger row records: the four staff movements, `order_shipment` — stock that left On hand because
 * a fulfilment was dispatched (system-written, no actor; hidden from the history read unless asked for) — or
 * `order_return` — stock a staff member put back on hand by accepting a return with a restock (carries the staff actor;
 * hidden from the history read unless asked for with `includeOrderReturns`). `order_refund` is its twin for units put back
 * from the refund page (`includeOrderRefunds`).
 */
export const STOCK_ADJUSTMENT_KINDS = [
  "receive",
  "adjust",
  "transfer_out",
  "transfer_in",
  "order_shipment",
  "order_return",
  "order_refund",
] as const;
export type StockAdjustmentKind = (typeof STOCK_ADJUSTMENT_KINDS)[number];

export function isStockAdjustmentKind(value: unknown): value is StockAdjustmentKind {
  return typeof value === "string" && (STOCK_ADJUSTMENT_KINDS as readonly string[]).includes(value);
}

export const DEFAULT_REASON_BY_KIND: Readonly<Record<StockAdjustmentKind, StockAdjustmentReason>> =
  {
    receive: "received",
    adjust: "correction",
    transfer_out: "correction",
    transfer_in: "correction",
    // storage-compat value only (the reason CHECK has no shipment reason); never offered in the staff reason picker
    order_shipment: "correction",
    // the order_return CHECK requires exactly this reason (a restock put units back on hand)
    order_return: "return_restock",
    order_refund: "return_restock",
  };

/**
 * What a use case appends. No timestamp: Prisma stamps `created_at` (database default); the in-memory log stamps
 * its injected `Clock`. One contract, two stampers.
 */
export interface InventoryAdjustmentAppend {
  /** UUID (`newHistoryId`), never derived from the event id. */
  readonly id: string;
  readonly tenantId: string;
  /** The physical `InventoryItem` id. */
  readonly itemId: string;
  readonly productRef: string;
  /** The EFFECTIVE variant the edit targeted (R7), even through a legacy product-level row. */
  readonly variantRef: string | null;
  readonly warehouseId: string;
  readonly kind: StockAdjustmentKind;
  readonly reason: StockAdjustmentReason;
  /** Change in on-hand; never 0 (no-ops are not logged). */
  readonly delta: number;
  readonly onHandAfter: number;
  readonly reservedAfter: number;
  /** `Principal.id` of the staff member; staff appends carry it (A2.3), system `order_shipment` rows have none. */
  readonly actorId: string | null;
  /** Trimmed, 1..200 characters, else null. */
  readonly note: string | null;
  /** `order_shipment` rows only: the order id (== `Reservation.reference`). Absent/null on every other kind. */
  readonly orderRef?: string | null;
  /** `order_shipment` rows only: the fulfilment that was dispatched. Absent/null on every other kind. */
  readonly fulfillmentOrderId?: string | null;
  /**
   * `order_return` rows only: the return request whose acceptance put the units back on hand (a bare id, never an FK).
   * `orderRef` is also set on those rows (the canonical order id). Absent/null on every other kind.
   */
  readonly returnRequestId?: string | null;
  /** `order_refund` rows only: the refund request that put the units back (a bare id). Absent/null on every other kind. */
  readonly refundRequestId?: string | null;
}

/** What a read returns (the persisted row). */
export interface InventoryAdjustmentEntry extends InventoryAdjustmentAppend {
  readonly createdAt: Date;
}

/**
 * Invariants both log adapters assert before writing. A violation is a programmer fault (the use cases never
 * produce one), so it throws a plain `Error` rather than returning a domain error.
 */
export function assertAdjustmentAppend(entry: InventoryAdjustmentAppend, tenantId: string): void {
  if (entry.tenantId !== tenantId) {
    throw new Error("inventory adjustment tenant does not match the tenant scope of the call");
  }
  if (entry.delta === 0) throw new Error("inventory adjustment delta must not be 0");
  for (const [name, value] of [
    ["delta", entry.delta],
    ["onHandAfter", entry.onHandAfter],
    ["reservedAfter", entry.reservedAfter],
  ] as const) {
    if (!Number.isInteger(value))
      throw new Error(`inventory adjustment ${name} must be an integer`);
  }
  if (entry.onHandAfter < 0) throw new Error("inventory adjustment onHandAfter must be >= 0");
  if (entry.reservedAfter < 0 || entry.reservedAfter > entry.onHandAfter) {
    throw new Error("inventory adjustment reservedAfter must be within 0..onHandAfter");
  }
  if (entry.note !== null && (entry.note.length < 1 || entry.note.length > STOCK_NOTE_MAX_LENGTH)) {
    throw new Error(`inventory adjustment note must be 1..${STOCK_NOTE_MAX_LENGTH} characters`);
  }
  const orderRef = entry.orderRef ?? null;
  const fulfillmentOrderId = entry.fulfillmentOrderId ?? null;
  const returnRequestId = entry.returnRequestId ?? null;
  const refundRequestId = entry.refundRequestId ?? null;
  if (refundRequestId !== null && entry.kind !== "order_refund") {
    throw new Error("inventory adjustment refundRequestId is order_refund only");
  }
  if (entry.kind === "order_shipment") {
    if (orderRef === null || orderRef.length === 0) {
      throw new Error("inventory adjustment order_shipment requires a non-empty orderRef");
    }
    if (fulfillmentOrderId === null || fulfillmentOrderId.length === 0) {
      throw new Error(
        "inventory adjustment order_shipment requires a non-empty fulfillmentOrderId",
      );
    }
    if (entry.delta >= 0) throw new Error("inventory adjustment order_shipment delta must be < 0");
    if (entry.reason !== "correction") {
      throw new Error("inventory adjustment order_shipment reason must be 'correction'");
    }
    if (returnRequestId !== null) {
      throw new Error("inventory adjustment returnRequestId is order_return only");
    }
  } else if (entry.kind === "order_return" || entry.kind === "order_refund") {
    const { kind } = entry;
    const [field, sourceId, otherId] =
      kind === "order_return"
        ? ["returnRequestId", returnRequestId, refundRequestId]
        : ["refundRequestId", refundRequestId, returnRequestId];
    // "non-blank" = at least one non-whitespace character: a tab or newline is not content (mirrors the CHECK's
    // `~ '[^[:space:]]'`)
    if (orderRef === null || orderRef.trim().length === 0) {
      throw new Error(`inventory adjustment ${kind} requires a non-blank orderRef`);
    }
    if (sourceId == null || !UUID_ANY_CASE.test(sourceId)) {
      throw new Error(`inventory adjustment ${kind} requires a UUID ${field}`);
    }
    if (fulfillmentOrderId !== null || otherId !== null) {
      throw new Error(`inventory adjustment ${kind} must not carry another source id`);
    }
    if (entry.delta <= 0) throw new Error(`inventory adjustment ${kind} delta must be > 0`);
    if (entry.reason !== "return_restock") {
      throw new Error(`inventory adjustment ${kind} reason must be 'return_restock'`);
    }
    if (entry.actorId === null || entry.actorId.trim().length === 0) {
      throw new Error(`inventory adjustment ${kind} requires a non-blank actorId`);
    }
  } else if (orderRef !== null || fulfillmentOrderId !== null || returnRequestId !== null) {
    throw new Error(
      "inventory adjustment orderRef/fulfillmentOrderId/returnRequestId are order_shipment/order_return only",
    );
  }
}
