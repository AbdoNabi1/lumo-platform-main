import type {
  CreateShipmentRequest,
  InventoryPort,
  NotificationPort,
  OrderLineFact,
  OrderLinesPort,
  OrdersPort,
  ProcessedCarrierWebhookStore,
  ProviderShipment,
  ReservationItem,
  ReservationResult,
  ShippingProviderPort,
} from "../application/ports";

/**
 * Offline in-memory stub adapters for the 4 reference-only outbound ports + the carrier-webhook
 * dedup store. Production swaps these for the real Orders/Inventory adapters + per-carrier
 * `ShippingProviderPort` implementations at the composition root — unchanged interface.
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
 * ref-bearing create is REFUSED (never accepted unvalidated). Ref-less creates never reach it.
 */
export class NoOrderLines implements OrderLinesPort {
  linesOf(): Promise<readonly OrderLineFact[] | null> {
    return Promise.resolve(null);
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
