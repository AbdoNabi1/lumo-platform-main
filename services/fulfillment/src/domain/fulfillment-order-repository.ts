import type { FulfillmentOrder } from "./fulfillment-order";

/** Persistence port for {@link FulfillmentOrder}. Implemented in infrastructure. The optional `tx` scopes the call to the caller's transaction (ADR-0003). ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface FulfillmentOrderRepository {
  save(fulfillmentOrder: FulfillmentOrder, tenantId: string, tx?: unknown): Promise<void>;
  findById(id: string, tenantId: string, tx?: unknown): Promise<FulfillmentOrder | null>;
  /** Looks up the fulfillment order opened for a given order (Phase A.30 admin Order Detail panel). */
  findByOrderRef(
    orderRef: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<FulfillmentOrder | null>;
  /**
   * Wave 3b-1b: EVERY fulfilment of an order (not just the newest), oldest first — the cancellation
   * cleanup must see all dispatched fulfilments of the order, and nothing else may be guessed.
   */
  findAllByOrderRef(
    orderRef: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly FulfillmentOrder[]>;
  /**
   * Plan 3B — the admin orders list: the CURRENT fulfillment order (the most recently opened) of each
   * given order, keyed by order ref, in ONE read. Orders with none are absent. Never one query per order.
   */
  findByOrderRefs(
    orderRefs: readonly string[],
    tenantId: string,
    tx?: unknown,
  ): Promise<ReadonlyMap<string, FulfillmentOrder>>;
  /**
   * Wave 3b-1b-2 — EVERY fulfilment of each given order in ONE read (the quantity accounting needs all of
   * them, never just the newest). Each list is oldest first by `(createdAt, id)`; orders without any
   * fulfilment are ABSENT (absence after a SUCCESSFUL read means "no fulfilments"; a failed read throws —
   * callers must never default to "unfulfilled"). `orderRefs` are de-duplicated; `[]` answers an empty map
   * without a query. The aggregates carry `attempts = []` on purpose: the accounting needs no attempt log
   * and a Home-sized batch must not hydrate it (detail reads keep their attempts).
   */
  findAllByOrderRefs(
    orderRefs: readonly string[],
    tenantId: string,
    tx?: unknown,
  ): Promise<ReadonlyMap<string, readonly FulfillmentOrder[]>>;
}
