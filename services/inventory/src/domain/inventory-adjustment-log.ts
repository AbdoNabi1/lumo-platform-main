import type { OrderLedgerReader } from "./order-ledger-reader";
import {
  STOCK_ADJUSTMENT_KINDS,
  type InventoryAdjustmentAppend,
  type InventoryAdjustmentEntry,
  type StockAdjustmentKind,
} from "./stock-adjustment";

/** Decoded history cursor; the wire form (base64url JSON) is built by the T3 read path. */
export interface HistoryCursor {
  /** ISO-8601 UTC with milliseconds (round-trips `new Date(x).toISOString()`). */
  readonly createdAt: string;
  /** UUID of the last emitted row. */
  readonly id: string;
}

export interface InventoryAdjustmentQuery {
  /** Nonempty. */
  readonly productId?: string;
  /** Nonempty; requires `productId` (validated by the use case). */
  readonly variantId?: string;
  /** Nonempty. */
  readonly warehouseId?: string;
  /**
   * One-variant drawer only: legacy (variant_ref NULL) physical item ids of this product that map to the variant
   * (R7). Matches `(variant_ref = variantId) OR (variant_ref IS NULL AND item_id IN legacyItemIds)`.
   */
  readonly legacyItemIds?: readonly string[];
  /**
   * Opt-in (R9): `true` also returns the system `order_shipment` rows. Absent/`false` — every old client — excludes
   * that kind in the query itself, BEFORE the page is cut, so a page is always `first` visible rows and a client
   * that does not know the kind never receives it.
   */
  readonly includeOrderShipments?: boolean;
  /**
   * Opt-in, INDEPENDENT of `includeOrderShipments`: `true` also returns the system `order_return` rows (stock a staff
   * member put back by accepting a return). Absent/`false` excludes them in the query itself, before the cursor and the
   * limit, exactly like R9 does for shipments. Never implied by `includeOrderShipments`.
   */
  readonly includeOrderReturns?: boolean;
  /** Opt-in, independent of the other two: `true` also returns the `order_refund` rows (put back from the refund page). */
  readonly includeOrderRefunds?: boolean;
  /** Already normalised to 1..100. */
  readonly first: number;
  readonly after?: HistoryCursor;
}

/**
 * The kinds a history page lists, by name: a row of a kind only a later version writes is never read, because a client
 * refuses a page with a kind it does not know. A new kind does not compile until it is decided here.
 */
export function listedAdjustmentKinds(
  query: Pick<
    InventoryAdjustmentQuery,
    "includeOrderShipments" | "includeOrderReturns" | "includeOrderRefunds"
  >,
): readonly StockAdjustmentKind[] {
  const listed: Readonly<Record<StockAdjustmentKind, boolean>> = {
    receive: true,
    adjust: true,
    transfer_out: true,
    transfer_in: true,
    order_shipment: query.includeOrderShipments === true,
    order_return: query.includeOrderReturns === true,
    order_refund: query.includeOrderRefunds === true,
  };
  return STOCK_ADJUSTMENT_KINDS.filter((kind) => listed[kind]);
}

/**
 * Append-only history of staff stock changes. Persisted in the SAME transaction as the stock change (A2.1/A2.3);
 * rows are never updated or deleted by the app.
 */
export interface InventoryAdjustmentLog extends OrderLedgerReader {
  /**
   * `tx` is REQUIRED (positional, not optional): history shares the item/outbox transaction. The Prisma adapter
   * additionally throws when it is undefined/null at runtime.
   */
  record(
    entries: readonly InventoryAdjustmentAppend[],
    tenantId: string,
    tx: unknown,
  ): Promise<void>;
  /**
   * Newest first: `ORDER BY created_at DESC, id DESC`. Returns up to `query.first + 1` rows (the caller
   * over-fetches by one, the same convention as the item repository's `list`). Joins `tx` when given, else uses a
   * tenant-scoped read.
   */
  list(
    query: InventoryAdjustmentQuery,
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly InventoryAdjustmentEntry[]>;
  /**
   * Insert-if-absent against the partial unique key `(tenant, fulfillment_order_id, item_id) WHERE kind =
   * 'order_shipment'`. `true` = this call inserted the row (the caller may now save the stock effect); `false` = a
   * row already existed for that key (touch nothing). Only a conflict on THAT key returns `false`: any other
   * failure (e.g. a reused history-row id, a CHECK) throws, so the caller's whole attempt rolls back. `tx` is the
   * caller's open tenant-scoped transaction and is required.
   */
  claimOrderShipment(
    entry: InventoryAdjustmentAppend,
    tenantId: string,
    tx: unknown,
  ): Promise<boolean>;
  /** Every `order_shipment` row of one fulfilment (any item), tenant-scoped, inside the caller's transaction. */
  findOrderShipments(
    fulfillmentOrderId: string,
    tenantId: string,
    tx: unknown,
  ): Promise<readonly InventoryAdjustmentEntry[]>;
  /**
   * Insert-if-absent against the partial unique key `(tenant_id, return_request_id, item_id) WHERE kind =
   * 'order_return'`. `true` = this call inserted the row (the caller may now save the stock effect); `false` = a row
   * already existed for that key (touch nothing). ONLY a conflict on THAT key returns `false`: a reused history-row id
   * (PK), a CHECK, RLS and every other failure throws. A `false` is NOT a replay proof (B7): the restock use case
   * treats it as a late failure and throws so its whole transaction rolls back. `tx` is required.
   */
  claimOrderReturn(
    entry: InventoryAdjustmentAppend,
    tenantId: string,
    tx: unknown,
  ): Promise<boolean>;
  /** {@link claimOrderReturn} for a refund: the key is `(tenant_id, refund_request_id, item_id) WHERE kind = 'order_refund'`. */
  claimOrderRefund(
    entry: InventoryAdjustmentAppend,
    tenantId: string,
    tx: unknown,
  ): Promise<boolean>;
}
