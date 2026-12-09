import type { Principal } from "@platform/contracts";
import { derivePaymentStatus, refundTotalsOf, type Order } from "@platform/orders";
import { logger } from "@platform/utils";
import type { WiredAdmin } from "../composition";
import type { AdminResponse } from "../interfaces/admin-response";
import { completedMinorOf, refundFactsUnavailable, refundTotalsFor } from "./order-refund-facts";

export interface RefundedOrderGuardOptions {
  /**
   * An order that already carries its fulfillment request is not started again: the entry answers its
   * existing idempotent result, calls no outbound port, and must not be hidden behind a refusal.
   */
  readonly exemptAlreadyRequested?: boolean;
}

/**
 * R12 — a fully refunded order is not fulfilled. The order route no longer ends the lifecycle with a
 * terminal `refunded` event, so the lifecycle alone cannot say "refunded": derive the shared payment
 * status from the order and its recorded refunds (the same function every reader uses) and refuse with
 * 409 `PAYMENT_REFUNDED`. The order and the sums are read through the guarded Orders seams (`orders:read`);
 * a missing/other-tenant order is the Orders 404, and money facts that cannot be read are a generic 503 —
 * either way nothing is created. Partially refunded orders keep the existing behaviour.
 *
 * Every entry that STARTS fulfilment work for an order (`POST /fulfillments`, `POST
 * /orders/:orderId/request-fulfillment`, `POST /orders/:orderId/advance` to `fulfillment_requested`) runs
 * this one preflight before any Inventory/Shipping call.
 */
export async function refusalForRefundedOrder(
  admin: WiredAdmin,
  principal: Principal,
  tenantId: string,
  orderId: string,
  options: RefundedOrderGuardOptions = {},
): Promise<AdminResponse | undefined> {
  let found: AdminResponse;
  try {
    found = await admin.orders.getOrder(principal, { tenantId, orderId });
  } catch (error) {
    logger.error("fulfillment preflight: order read failed", {
      tenantId,
      orderId,
      error: error instanceof Error ? error.message : String(error),
    });
    return refundFactsUnavailable();
  }
  if (found.status !== 200) {
    return [401, 403, 404].includes(found.status) ? found : refundFactsUnavailable();
  }
  const order = found.body as Order;
  if (options.exemptAlreadyRequested === true && order.fulfillmentRef !== undefined) {
    return undefined;
  }
  const refunds = await refundTotalsFor(admin, principal, tenantId, [order.id.toString()]);
  if (!refunds.ok) return refunds.response;
  const status = derivePaymentStatus(
    order.history,
    refundTotalsOf(order, completedMinorOf(refunds.byOrder, order.id.toString())),
  );
  if (status !== "refunded") return undefined;
  return {
    status: 409,
    body: { message: "A refunded order cannot be fulfilled", code: "PAYMENT_REFUNDED" },
  };
}
