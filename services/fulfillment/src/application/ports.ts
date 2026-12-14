/** Reports a fulfillment outcome to Orders — reference-only, Fulfillment never creates/modifies an order. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface OrdersPort {
  reportFulfillmentOutcome(orderRef: string, status: string, tenantId: string): Promise<void>;
}

export interface ReservationItem {
  readonly productRef: string;
  readonly quantity: number;
}

export interface ReservationResult {
  readonly confirmed: boolean;
  readonly reason?: string;
}

/** Requests a stock reservation from Inventory — reference-only, Fulfillment never reserves/modifies inventory itself. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface InventoryPort {
  reserve(
    orderRef: string,
    items: readonly ReservationItem[],
    tenantId: string,
  ): Promise<ReservationResult>;
}

export interface CreateShipmentRequest {
  /** ADR-0014 (WP-10, T10.3): the request's tenant — a carrier adapter resolves its per-tenant credentials from it. */
  readonly tenantId: string;
  readonly fulfillmentOrderId: string;
  readonly orderRef: string;
  /** Retry-safe: a repeated call with the same key must not create a second shipment at the carrier. */
  readonly idempotencyKey: string;
}

export interface ProviderShipment {
  readonly carrier: string;
  readonly carrierShipmentId: string;
  readonly trackingNumber?: string;
}

/** Carrier-agnostic outbound port — no provider-specific logic in the domain; multiple carriers are a composition/config choice. */
export interface ShippingProviderPort {
  createShipment(request: CreateShipmentRequest): Promise<ProviderShipment>;
}

/** Sends a best-effort lifecycle notification — reference-only, never blocks a transition's own result. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface NotificationPort {
  /** `detail` (Wave 2b) carries what a customer mail needs: which fulfillment, and its tracking. */
  notify(
    orderRef: string,
    status: string,
    tenantId: string,
    detail?: FulfillmentNotificationDetail,
  ): Promise<void>;
}

export interface FulfillmentNotificationDetail {
  readonly fulfillmentOrderId: string;
  readonly trackingNumber?: string;
  readonly carrier?: string;
  /** The merchant's own tracking link of a manual hand-off; never synthesized. */
  readonly trackingUrl?: string;
  /**
   * Wave 3b-1b-2: the canonical IMMUTABLE items of THIS fulfilment (never the order's), so a partial
   * dispatch's mail lists what this shipment carries and nothing else. Absent from older callers.
   */
  readonly items?: readonly {
    readonly productRef: string;
    readonly quantity: number;
    readonly orderItemRef?: string;
    readonly variantRef?: string;
  }[];
}

/** What the Orders row says once it is locked: does it exist for this tenant, and is it still open? */
export interface OrderLockState {
  readonly exists: boolean;
  readonly open: boolean;
}

/**
 * The lock seam for every transaction that persists a dispatch (wave 3b-1b, S4): the stock commit
 * for a dispatch and the cancellation cleanup both start by locking the order's Orders row
 * `FOR UPDATE`, so a cancellation and a dispatch persistence of the same order serialise.
 * Required (not optional) on the lifecycle deps so no composition can silently run unlocked.
 */
export interface OrderStockGatePort {
  /**
   * Sets the tenant scope on `tx` BEFORE the first read. A `PrismaUnitOfWork` transaction starts with
   * none, and an RLS-enforcing role would then see no fulfilment and never reach the lock.
   * The in-memory implementation is a no-op.
   */
  scope(tenantId: string, tx: unknown): Promise<void>;
  /**
   * Takes the tenant's Orders row `FOR UPDATE` inside `tx` and reports its openness, read under the
   * lock. `exists: false` also covers a non-UUID reference (it can name no order).
   */
  lock(orderRef: string, tenantId: string, tx: unknown): Promise<OrderLockState>;
}

/** One line of an order, as Orders knows it — the authority a fulfilment item's refs are checked against. */
export interface OrderLineFact {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly quantity: number;
}

/**
 * Reads the lines of an order in THIS tenant INSIDE the caller's transaction (the scoped,
 * already-locked one), for resolving what a new fulfilment's items ship and how much is left.
 * `null` = no such order in this tenant (also another tenant's); a throw = facts unavailable (never
 * answered as "no lines"). There is deliberately NO non-transactional read: it would consult a second
 * transaction while the Orders row lock is held in the first (wave 3b-1b-2, Sol R2).
 */
export interface OrderLinesPort {
  linesOfInTx(
    orderRef: string,
    tenantId: string,
    tx: unknown,
  ): Promise<readonly OrderLineFact[] | null>;
}

/** Replay-safe carrier-webhook dedup — unique per `(tenant, carrier, event)`, backing `RecordCarrierWebhook`'s idempotency. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface ProcessedCarrierWebhookStore {
  hasProcessed(carrier: string, eventId: string, tenantId: string): Promise<boolean>;
  markProcessed(carrier: string, eventId: string, tenantId: string): Promise<void>;
}
