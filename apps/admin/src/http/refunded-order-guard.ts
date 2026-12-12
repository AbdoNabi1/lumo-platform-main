import type { Principal } from "@platform/contracts";
import { derivePaymentStatus, isOpenOrder, refundTotalsOf, type Order } from "@platform/orders";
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
  const facts = await loadOrder(admin, principal, tenantId, orderId);
  if (!facts.ok) return facts.response;
  const order = facts.order;
  if (options.exemptAlreadyRequested === true && order.fulfillmentRef !== undefined) {
    return undefined;
  }
  return refundRefusal(admin, principal, tenantId, order);
}

/**
 * Wave 3b-1b — the preflight of a MANUAL hand-off ("Mark as shipped"), keyed by the PERSISTED order
 * reference of the fulfilment (never a request-supplied order id). It reads the order once through the
 * same guarded seam and answers, in order: a missing/other-tenant order is the Orders 404; a cancelled or
 * closed order is 409 `ORDER_NOT_OPEN`; a fully refunded one is 409 `PAYMENT_REFUNDED` (the same money
 * rule as every other fulfilment entry); facts that cannot be read are the generic 503. This is the
 * friendly pre-check — the authoritative order-open check runs again under the Orders row lock inside the
 * mutation (`MarkFulfillmentShipped`). Carrier webhooks and mirrors never call this: goods that
 * physically shipped are still accounted for.
 */
export async function refusalForShipment(
  admin: WiredAdmin,
  principal: Principal,
  tenantId: string,
  orderId: string,
): Promise<AdminResponse | undefined> {
  const facts = await loadOrder(admin, principal, tenantId, orderId);
  if (!facts.ok) return facts.response;
  if (!isOpenOrder(facts.order.history)) {
    return {
      status: 409,
      body: {
        message: "A cancelled or closed order cannot be marked as shipped",
        code: "ORDER_NOT_OPEN",
      },
    };
  }
  return refundRefusal(admin, principal, tenantId, facts.order);
}

type OrderRead =
  | { readonly ok: true; readonly order: Order }
  | { readonly ok: false; readonly response: AdminResponse };

/** Reads the order through the guarded Orders seam; a rejected or odd read is the generic 503, never a pass. */
async function loadOrder(
  admin: WiredAdmin,
  principal: Principal,
  tenantId: string,
  orderId: string,
): Promise<OrderRead> {
  let found: AdminResponse;
  try {
    found = await admin.orders.getOrder(principal, { tenantId, orderId });
  } catch (error) {
    logger.error("fulfillment preflight: order read failed", {
      tenantId,
      orderId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, response: refundFactsUnavailable() };
  }
  if (found.status !== 200) {
    return {
      ok: false,
      response: [401, 403, 404].includes(found.status) ? found : refundFactsUnavailable(),
    };
  }
  return { ok: true, order: found.body as Order };
}

/** 409 `PAYMENT_REFUNDED` when recorded refunds cover the order; the generic 503 when they cannot be read. */
async function refundRefusal(
  admin: WiredAdmin,
  principal: Principal,
  tenantId: string,
  order: Order,
): Promise<AdminResponse | undefined> {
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
