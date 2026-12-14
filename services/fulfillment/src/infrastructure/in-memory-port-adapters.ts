import type {
  CreateShipmentRequest,
  InventoryPort,
  NotificationPort,
  OrderLineFact,
  OrderLinesPort,
  OrderLockState,
  OrdersPort,
  OrderStockGatePort,
  ProcessedCarrierWebhookStore,
  ProviderShipment,
  ReservationItem,
  ReservationResult,
  ShippingProviderPort,
} from "../application/ports";

/**
 * Offline in-memory stub adapters for the reference-only outbound ports + the carrier-webhook dedup
 * store. Production swaps these for the real Orders/Inventory adapters at the composition root. The
 * `InMemoryShippingProvider` below belongs to the in-memory graph ONLY: the Prisma graph never gets a
 * fake carrier (it would fabricate `offline-carrier` shipments and tracking numbers on real rows).
 */
export class InMemoryOrdersAdapter implements OrdersPort {
  async reportFulfillmentOutcome(): Promise<void> {
    // Offline stub: no-op. Production swaps this for the Orders adapter.
  }
}

export class InMemoryInventoryAdapter implements InventoryPort {
  async reserve(_orderRef: string, _items: readonly ReservationItem[]): Promise<ReservationResult> {
    return { confirmed: true };
  }
}

/**
 * The default {@link OrderLinesPort} when no real reader is wired: it knows no order, so a
 * create is REFUSED with a 404 (never accepted unvalidated).
 */
export class NoOrderLines implements OrderLinesPort {
  linesOfInTx(): Promise<readonly OrderLineFact[] | null> {
    return Promise.resolve(null);
  }
}

/**
 * Seedable in-memory {@link OrderLinesPort} for fixtures: knows exactly the orders seeded per
 * (tenant, order ref), answers `null` for everything else, and records every read with its tx so a
 * test can assert the read used the caller's transaction.
 */
export class InMemoryOrderLines implements OrderLinesPort {
  readonly reads: { readonly orderRef: string; readonly tenantId: string; readonly tx: unknown }[] =
    [];
  private readonly orders = new Map<string, readonly OrderLineFact[]>();
  failWith: Error | null = null;

  seed(tenantId: string, orderRef: string, lines: readonly OrderLineFact[]): this {
    this.orders.set(JSON.stringify([tenantId, orderRef]), lines);
    return this;
  }

  linesOfInTx(
    orderRef: string,
    tenantId: string,
    tx: unknown,
  ): Promise<readonly OrderLineFact[] | null> {
    this.reads.push({ orderRef, tenantId, tx });
    if (this.failWith !== null) return Promise.reject(this.failWith);
    return Promise.resolve(this.orders.get(JSON.stringify([tenantId, orderRef])) ?? null);
  }
}

/**
 * The in-memory {@link OrderStockGatePort}: never blocks. Answers `{ exists: true, open: true }`
 * unless a test seeds `closedOrders` / `missingOrders`, and records every call so tests can assert
 * scope-before-peek and lock-before-eligibility ordering. The in-memory graph's stores share no
 * journal with Orders, so this is test/dev only and documented as non-atomic across contexts.
 */
export class InMemoryOrderStockGate implements OrderStockGatePort {
  readonly closedOrders = new Set<string>();
  readonly missingOrders = new Set<string>();
  readonly calls: { readonly kind: "scope" | "lock"; readonly ref: string }[] = [];

  scope(tenantId: string): Promise<void> {
    this.calls.push({ kind: "scope", ref: tenantId });
    return Promise.resolve();
  }

  lock(orderRef: string): Promise<OrderLockState> {
    this.calls.push({ kind: "lock", ref: orderRef });
    return Promise.resolve({
      exists: !this.missingOrders.has(orderRef),
      open: !this.closedOrders.has(orderRef),
    });
  }
}

export class InMemoryShippingProvider implements ShippingProviderPort {
  private counter = 0;

  async createShipment(request: CreateShipmentRequest): Promise<ProviderShipment> {
    this.counter += 1;
    return {
      carrier: "offline-carrier",
      carrierShipmentId: `ship-${request.orderRef}-${this.counter}`,
      trackingNumber: `track-${request.orderRef}-${this.counter}`,
    };
  }
}

export class InMemoryNotificationAdapter implements NotificationPort {
  async notify(): Promise<void> {
    // Offline stub: no-op. Production swaps this for the Notifications adapter.
  }
}

/**
 * Replay-safe carrier-webhook dedup — in-memory `Set` keyed `(tenantId, carrier, eventId)`.
 *
 * This is the ONLY implementation in either composition branch (`composition.ts` builds it outside
 * the `prisma ?` branch): there is no Prisma-backed dedup store for fulfillment, so the set is lost
 * on restart and not shared across instances. A durable store is a separate, open gap (see the T10.7
 * inventory in `docs/plans/phase-7/WP-10-multi-tenant-runtime.md`).
 */
export class InMemoryProcessedCarrierWebhookStore implements ProcessedCarrierWebhookStore {
  private readonly processed = new Set<string>();

  async hasProcessed(carrier: string, eventId: string, tenantId: string): Promise<boolean> {
    return this.processed.has(JSON.stringify([tenantId, carrier, eventId]));
  }

  async markProcessed(carrier: string, eventId: string, tenantId: string): Promise<void> {
    this.processed.add(JSON.stringify([tenantId, carrier, eventId]));
  }
}
