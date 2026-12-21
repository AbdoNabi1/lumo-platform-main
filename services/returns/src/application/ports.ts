/** Reports a return outcome to Orders — reference-only, Returns never modifies orders itself. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface OrdersPort {
  reportReturnOutcome(orderRef: string, status: string, tenantId: string): Promise<void>;
}

/** Sends a best-effort lifecycle notification — reference-only, never blocks a transition's own result. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface NotificationPort {
  notify(orderRef: string, status: string, tenantId: string): Promise<void>;
}

/** Requests a refund from Payments — reference-only, retry-safe (idempotency key). The amount is caller-provided; Returns never calculates it. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface PaymentsPort {
  requestRefund(
    orderRef: string,
    amountMinor: number,
    currency: string,
    idempotencyKey: string,
    tenantId: string,
  ): Promise<void>;
}

/**
 * Verifies a staff-decided refund amount does not exceed the refundable ceiling for the order
 * (Phase A.1, F-04) — reference-only, Returns never computes the ceiling itself (Returns prices
 * nothing, by design). Optional: when unwired, behavior is unchanged from before this port
 * existed, same convention as Orders' `PaymentVerificationPort`. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter.
 */
export interface RefundVerificationPort {
  isRefundable(
    orderRef: string,
    amountMinor: number,
    currency: string,
    tenantId: string,
  ): Promise<boolean>;
}

export interface RestockItem {
  readonly productRef: string;
  readonly quantity: number;
}

/** Requests a restock for accepted items — reference-only, Returns never moves inventory itself. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface InventoryPort {
  restock(orderRef: string, items: readonly RestockItem[], tenantId: string): Promise<void>;
}

/** Verifies a return shipment with Shipping — reference-only, Returns never owns the shipment lifecycle itself. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface ShippingPort {
  verifyReturnShipment(orderRef: string, tenantId: string): Promise<boolean>;
}

/**
 * Runs `work` in ONE tenant-scoped transaction (the tenant GUC is applied BEFORE `work`, so row-level security sees it
 * for every statement). Returns-local so this context imports neither `@platform/db` nor `@platform/inventory`; the
 * admin composition root supplies the implementation (structurally the inventory `TenantUnitOfWork`). Throwing rolls
 * back every write made inside; `tx` is the adapter's opaque context.
 */
export interface TenantScopedUnitOfWork {
  run<T>(tenantId: string, work: (tx: unknown) => Promise<T>): Promise<T>;
}

/** One line of an order as Orders recorded it — the authority for what may be returned. */
export interface ReturnOrderLine {
  /** Canonical lowercase uuid of the order line. */
  readonly orderItemRef: string;
  readonly productRef: string;
  /** The variant snapshot of the line; `null` for an order placed before variants were tracked. */
  readonly variantRef: string | null;
  readonly quantity: number;
}

/** What Returns needs to know about one tenant order, read in the caller's transaction. */
export interface ReturnOrderFacts {
  /** The canonical (trimmed, lowercase, hyphenated) order id; the only spelling a NEW return ever stores. */
  readonly canonicalRef: string;
  /** Informational only, NEVER a gate: a completed order is `closed` and stays returnable (C-B1). */
  readonly open: boolean;
  /** The order's history holds a `cancelled` event (even if it was closed afterwards). */
  readonly cancelled: boolean;
  /**
   * Something physical can come back: a matching `order_shipment` deduction, a fulfilment with `dispatchedAt`, or a
   * proven pre-cutover dispatch (dispatched/in transit/out for delivery/delivered/delivery failed/returned status or
   * `deliveredAt`). The order being `closed` alone is NOT evidence.
   */
  readonly hasShipmentEvidence: boolean;
  /** Canonical uuid plus the DISTINCT historical fulfilment spellings that are canonical up to case/whitespace (L-A1). */
  readonly orderRefAliases: readonly string[];
  readonly lines: readonly ReturnOrderLine[];
}

export interface ReturnOrdersPort {
  /**
   * FIRST statement of create/accept: normalize the ref (trim, hyphenated UUID, lowercase) BEFORE locking, lock the
   * order row, then read order + aliases + evidence in the SAME tx. `null` = no such order (also another tenant's,
   * also a non-UUID ref); nothing is locked in that case.
   */
  lockAndReadInTx(
    orderRef: string,
    tenantId: string,
    tx: unknown,
  ): Promise<ReturnOrderFacts | null>;
  /** The same read without the lock (list / preview). */
  readInTx(orderRef: string, tenantId: string, tx: unknown): Promise<ReturnOrderFacts | null>;
}
