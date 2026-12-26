import type { FulfillmentOrderRepository } from "@platform/fulfillment";
import type { OrderRepository } from "@platform/orders";
import type { LabelGateVerdict } from "@platform/shipping";
import type { LockedOrderState } from "./order-stock-cleanup";

export interface LabelGateDeps {
  readonly fulfilments: Pick<FulfillmentOrderRepository, "findById">;
  readonly orders: Pick<OrderRepository, "findById">;
  /** Production: `lockOrderForStock`. */
  readonly lockOrder: (tx: unknown, tenantId: string, orderId: string) => Promise<LockedOrderState>;
}

/** The fulfilment a label is asked for, and the cash the carrier would be told to collect. */
export interface LabelAsked {
  readonly tenantId: string;
  readonly fulfillmentRef: string;
  readonly codAmountMinor: number;
  readonly currency: string;
}

/**
 * Whether a label may still be asked for, in the transaction that stores the attempt. The order lock is held until that
 * commits, so a cancellation or an edit either sees the attempt, or is seen here. Nothing about the fulfilment or the
 * sum is trusted from before the lock.
 */
export async function labelGateOf(
  deps: LabelGateDeps,
  asked: LabelAsked,
  tx: unknown,
): Promise<LabelGateVerdict> {
  const { tenantId, fulfillmentRef } = asked;
  const found = await deps.fulfilments.findById(fulfillmentRef, tenantId, tx);
  if (found === null) return "ok";
  const orderId = found.orderRef.trim().toLowerCase();
  const state = await deps.lockOrder(tx, tenantId, orderId);
  if (!state.exists) return "ok";
  if (!state.open) return "order_closed";
  const fulfilment = await deps.fulfilments.findById(fulfillmentRef, tenantId, tx);
  if (fulfilment?.status.value === "cancelled") return "changed";
  if (asked.codAmountMinor === 0) return "ok";
  const order = await deps.orders.findById(orderId, tenantId, tx);
  if (order === null) return "ok";
  const total = order.totalAmount();
  return total.amountMinor === asked.codAmountMinor && order.currency === asked.currency
    ? "ok"
    : "changed";
}
