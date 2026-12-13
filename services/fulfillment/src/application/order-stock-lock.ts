import type { FulfillmentOrder } from "../domain/fulfillment-order";
import type { FulfillmentOrderRepository } from "../domain/fulfillment-order-repository";
import type { OrderLockState, OrderStockGatePort } from "./ports";

export interface LockedFulfillment {
  /** The fulfilment RE-READ under the Orders lock; `null` when it does not exist for this tenant. */
  readonly order: FulfillmentOrder | null;
  /** The Orders row's state read under the lock; `null` when there was no fulfilment to learn the order from. */
  readonly lock: OrderLockState | null;
}

/**
 * The ONE way a dispatch-persisting transaction reads its fulfilment (wave 3b-1b, S4):
 *
 *  1. `gate.scope` — tenant scope on the transaction BEFORE any read (a `PrismaUnitOfWork` tx has none);
 *  2. peek `findById` — only to learn the PERSISTED `orderRef`;
 *  3. `gate.lock(orderRef)` — the Orders row `FOR UPDATE`, before any eligibility read or mutation;
 *  4. re-read the fulfilment under the lock, so a concurrent carrier attach / cancellation is seen.
 *
 * The caller then validates and mutates the re-read aggregate. Never retry inside the aborted
 * transaction: a lock timeout / deadlock escapes and `withConcurrencyRetry` repeats the WHOLE attempt.
 */
export async function lockedFindById(
  deps: {
    readonly fulfillmentOrders: Pick<FulfillmentOrderRepository, "findById">;
    readonly orderStockGate: OrderStockGatePort;
  },
  tx: unknown,
  fulfillmentOrderId: string,
  tenantId: string,
): Promise<LockedFulfillment> {
  await deps.orderStockGate.scope(tenantId, tx);
  const peek = await deps.fulfillmentOrders.findById(fulfillmentOrderId, tenantId, tx);
  if (peek === null) return { order: null, lock: null };
  const lock = await deps.orderStockGate.lock(peek.orderRef, tenantId, tx);
  const order = await deps.fulfillmentOrders.findById(fulfillmentOrderId, tenantId, tx);
  return { order, lock };
}
