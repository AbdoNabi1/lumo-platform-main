import type { EventContext, OutboxWriter } from "@platform/messaging";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import type { FulfillmentOrderRepository } from "../domain/fulfillment-order-repository";

export interface InMemoryFulfillmentOrderRepositoryDeps {
  readonly outbox: OutboxWriter;
  readonly context: EventContext;
}

/** When a stored fulfilment was opened: the in-memory twin of the `created_at` column. */
interface Opened {
  readonly createdAt: number;
  readonly id: string;
}

/** The same aggregate without its attempt log — what the batch accounting read hydrates (like Prisma). */
function withoutAttempts(order: FulfillmentOrder): FulfillmentOrder {
  return FulfillmentOrder.reconstitute(
    order.id,
    order.orderRef,
    order.items,
    order.status,
    order.version,
    {
      attempts: [],
      packages: order.packages,
      carrierReference: order.carrierReference,
      trackingNumber: order.trackingNumber,
      deliveredAt: order.deliveredAt,
      manualCarrierName: order.manualCarrierName,
      trackingUrl: order.trackingUrl,
      dispatchedAt: order.dispatchedAt,
    },
  );
}

function byOpening(a: Opened, b: Opened): number {
  if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** In-memory `FulfillmentOrderRepository`. Persists the aggregate and writes events to the outbox on save. ADR-0014 (WP-10, T10.3): keyed by `(tenantId, id)`. */
export class InMemoryFulfillmentOrderRepository implements FulfillmentOrderRepository {
  private readonly store = new Map<string, Map<string, FulfillmentOrder>>();
  /** `tenantId → id → opening time`; the explicit creation metadata every ordered read sorts by `(createdAt, id)`. */
  private readonly opened = new Map<string, Map<string, number>>();
  private lastOpened = 0;
  private readonly outbox: OutboxWriter;
  private readonly context: EventContext;

  constructor(deps: InMemoryFulfillmentOrderRepositoryDeps) {
    this.outbox = deps.outbox;
    this.context = deps.context;
  }

  async save(fulfillmentOrder: FulfillmentOrder, tenantId: string, tx?: unknown): Promise<void> {
    let bucket = this.store.get(tenantId);
    if (bucket === undefined) {
      bucket = new Map();
      this.store.set(tenantId, bucket);
    }
    const id = fulfillmentOrder.id.toString();
    if (!bucket.has(id)) this.recordOpening(tenantId, id, this.nextOpening());
    bucket.set(id, fulfillmentOrder);
    await this.outbox.write(fulfillmentOrder.pullDomainEvents(), { ...this.context, tenantId }, tx);
  }

  async findById(id: string, tenantId: string): Promise<FulfillmentOrder | null> {
    return this.store.get(tenantId)?.get(id) ?? null;
  }

  /**
   * Test/seed hook: pins the opening time of a stored fulfilment (what `created_at` is in Postgres), so
   * a test can model two fulfilments opened in the same instant and prove the `id` tie-break. Without it
   * each save gets a strictly increasing synthetic time, i.e. insertion order is opening order.
   */
  seedOpenedAt(id: string, tenantId: string, openedAt: Date): void {
    this.recordOpening(tenantId, id, openedAt.getTime());
  }

  /** The most recently opened one by `(createdAt, id)` — the same answer as the Prisma `desc` read. */
  findByOrderRef(orderRef: string, tenantId: string): Promise<FulfillmentOrder | null> {
    return Promise.resolve(this.ordered(orderRef, tenantId).at(-1) ?? null);
  }

  findAllByOrderRef(orderRef: string, tenantId: string): Promise<readonly FulfillmentOrder[]> {
    return Promise.resolve(this.ordered(orderRef, tenantId));
  }

  /** The newest fulfilment of each order by `(createdAt, id)`. */
  findByOrderRefs(
    orderRefs: readonly string[],
    tenantId: string,
  ): Promise<ReadonlyMap<string, FulfillmentOrder>> {
    const found = new Map<string, FulfillmentOrder>();
    for (const orderRef of new Set(orderRefs)) {
      const newest = this.ordered(orderRef, tenantId).at(-1);
      if (newest !== undefined) found.set(orderRef, newest);
    }
    return Promise.resolve(found);
  }

  findAllByOrderRefs(
    orderRefs: readonly string[],
    tenantId: string,
  ): Promise<ReadonlyMap<string, readonly FulfillmentOrder[]>> {
    const grouped = new Map<string, readonly FulfillmentOrder[]>();
    for (const orderRef of new Set(orderRefs)) {
      const all = this.ordered(orderRef, tenantId);
      if (all.length > 0) grouped.set(orderRef, all.map(withoutAttempts));
    }
    return Promise.resolve(grouped);
  }

  private nextOpening(): number {
    this.lastOpened = Math.max(Date.now(), this.lastOpened + 1);
    return this.lastOpened;
  }

  private recordOpening(tenantId: string, id: string, createdAt: number): void {
    let bucket = this.opened.get(tenantId);
    if (bucket === undefined) {
      bucket = new Map();
      this.opened.set(tenantId, bucket);
    }
    bucket.set(id, createdAt);
  }

  /** Every fulfilment of the order in this tenant, oldest first by `(createdAt, id)`. */
  private ordered(orderRef: string, tenantId: string): FulfillmentOrder[] {
    const times = this.opened.get(tenantId);
    return [...(this.store.get(tenantId)?.values() ?? [])]
      .filter((fulfillmentOrder) => fulfillmentOrder.orderRef === orderRef)
      .map((fulfillmentOrder): [FulfillmentOrder, Opened] => {
        const id = fulfillmentOrder.id.toString();
        return [fulfillmentOrder, { id, createdAt: times?.get(id) ?? 0 }];
      })
      .sort(([, a], [, b]) => byOpening(a, b))
      .map(([fulfillmentOrder]) => fulfillmentOrder);
  }
}
