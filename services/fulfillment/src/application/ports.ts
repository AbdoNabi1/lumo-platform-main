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
}

/** One line of an order, as Orders knows it — the authority a fulfilment item's refs are checked against. */
export interface OrderLineFact {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly quantity: number;
}

/**
 * Reads the lines of an order in THIS tenant, for validating the refs a fulfilment item carries.
 * `null` = no such order in this tenant; a throw = facts unavailable (never answered as "no lines").
 */
export interface OrderLinesPort {
  linesOf(orderRef: string, tenantId: string): Promise<readonly OrderLineFact[] | null>;
}

/** Replay-safe carrier-webhook dedup — unique per `(tenant, carrier, event)`, backing `RecordCarrierWebhook`'s idempotency. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface ProcessedCarrierWebhookStore {
  hasProcessed(carrier: string, eventId: string, tenantId: string): Promise<boolean>;
  markProcessed(carrier: string, eventId: string, tenantId: string): Promise<void>;
}
