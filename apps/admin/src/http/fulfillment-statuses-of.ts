import type { Principal } from "@platform/contracts";
import {
  computeOrderQuantities,
  deriveAggregateStatus,
  quantityFulfilmentOf,
  type FulfillmentOrder,
  type OrderQuantities,
  type QuantityOrderLine,
} from "@platform/fulfillment";
import type { Order, OrderFulfillmentStatus, OrderLineSummary } from "@platform/orders";
import { logger, toErrorEnvelope, UnexpectedError } from "@platform/utils";
import type { WiredAdmin } from "../composition";
import type { AdminResponse } from "../interfaces/admin-response";

/**
 * Wave 3b-1b-2 — the ONE reader of "what is the fulfilment state of these orders". Every list, detail,
 * Unfulfilled view, bulk Fulfill, Home count and export row calls {@link fulfillmentFactsOf}: ONE batched
 * read of EVERY fulfilment of the orders, grouped per order, folded with the order's own lines by the one
 * accounting module (`computeOrderQuantities` / `deriveAggregateStatus` in `@platform/fulfillment`).
 * The newest-only status reader this replaces lost every older fulfilment of a partially fulfilled order.
 *
 * Failure rule: a read that fails (a non-200, a thrown error, an unusable body) is returned as the response
 * so the caller fails; an order is NEVER defaulted to "unfulfilled". Only a SUCCESSFUL read that has no
 * fulfilment for an order means "no fulfilments".
 */

/** One order as the accounting needs it: its id and its canonical lines. */
export interface OrderLinesInput {
  readonly orderId: string;
  readonly lines: readonly QuantityOrderLine[];
}

/** The canonical lines of a loaded order (`orderItemRef` = the order item's id), exactly as the tx lines adapter maps them. */
export function linesOfOrder(order: Order): OrderLinesInput {
  return {
    orderId: order.id.toString(),
    lines: order.items.map((item) => ({
      orderItemRef: item.id.toString(),
      productRef: item.snapshot.productId,
      variantRef: item.snapshot.variantRef ?? null,
      quantity: item.quantity,
    })),
  };
}

export interface OrderFulfilmentFacts {
  readonly orderId: string;
  readonly quantities: OrderQuantities;
  /** `deriveAggregateStatus(quantities)` — the one aggregate status every surface shows. */
  readonly status: OrderFulfillmentStatus;
  /** Every fulfilment of the order, oldest first (cards / DTO). Attempts are not loaded by this read. */
  readonly fulfilments: readonly FulfillmentOrder[];
}

export type OrderFulfilmentFactsRead =
  | { readonly ok: true; readonly byOrder: ReadonlyMap<string, OrderFulfilmentFacts> }
  | { readonly ok: false; readonly response: AdminResponse };

/** A required fact could not be read: a generic 503 — never a made-up "unfulfilled" and no cause text. */
export function fulfillmentFactsUnavailable(): AdminResponse {
  return {
    status: 503,
    body: toErrorEnvelope(new UnexpectedError("The order's fulfilment facts are unavailable")),
  };
}

/**
 * The facts of each given order from ONE read of all their fulfilments. `orders` carry the lines the
 * quantities are computed against (loaded orders, or {@link orderLinesOf} for Home); every requested order
 * has an entry (no fulfilments ⇒ quantities from `[]`, status `unfulfilled`).
 */
export async function fulfillmentFactsOf(
  admin: Pick<WiredAdmin, "orders">,
  principal: Principal,
  tenantId: string,
  orders: readonly OrderLinesInput[],
): Promise<OrderFulfilmentFactsRead> {
  if (orders.length === 0) return { ok: true, byOrder: new Map() };
  let response: AdminResponse;
  try {
    response = await admin.orders.allFulfillmentsOfOrders(principal, {
      tenantId,
      orderIds: orders.map((order) => order.orderId),
    });
  } catch (error) {
    logger.error("order fulfilment facts read failed", {
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, response: fulfillmentFactsUnavailable() };
  }
  if (response.status !== 200) return { ok: false, response };
  if (!(response.body instanceof Map)) {
    return { ok: false, response: fulfillmentFactsUnavailable() };
  }
  const grouped = response.body as ReadonlyMap<string, readonly FulfillmentOrder[]>;
  const byOrder = new Map<string, OrderFulfilmentFacts>();
  for (const { orderId, lines } of orders) {
    const fulfilments = grouped.get(orderId) ?? [];
    const quantities = computeOrderQuantities(lines, fulfilments.map(quantityFulfilmentOf));
    byOrder.set(orderId, {
      orderId,
      quantities,
      status: deriveAggregateStatus(quantities),
      fulfilments,
    });
  }
  return { ok: true, byOrder };
}

export type OrderLinesRead =
  | { readonly ok: true; readonly orders: readonly OrderLinesInput[] }
  | { readonly ok: false; readonly response: AdminResponse };

/**
 * The lines of orders known only by id (Home): ONE batched Orders read. An id the read does not answer for
 * is not "an order with no lines" — that would silently drop it from the count — so it fails the caller.
 */
export async function orderLinesOf(
  admin: Pick<WiredAdmin, "orders">,
  principal: Principal,
  tenantId: string,
  orderIds: readonly string[],
): Promise<OrderLinesRead> {
  if (orderIds.length === 0) return { ok: true, orders: [] };
  let response: AdminResponse;
  try {
    response = await admin.orders.orderLinesOfOrders(principal, { tenantId, orderIds });
  } catch (error) {
    logger.error("order lines read failed", {
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, response: fulfillmentFactsUnavailable() };
  }
  if (response.status !== 200) return { ok: false, response };
  if (!(response.body instanceof Map)) {
    return { ok: false, response: fulfillmentFactsUnavailable() };
  }
  const byId = response.body as ReadonlyMap<string, readonly OrderLineSummary[]>;
  const orders: OrderLinesInput[] = [];
  for (const orderId of orderIds) {
    const lines = byId.get(orderId);
    if (lines === undefined) {
      logger.error("order lines read did not answer for an order", { tenantId, orderId });
      return { ok: false, response: fulfillmentFactsUnavailable() };
    }
    orders.push({ orderId, lines });
  }
  return { ok: true, orders };
}

/**
 * The facts of an order that the SUCCESSFUL read above answered for. {@link fulfillmentFactsOf} gives every
 * requested order an entry, so a missing one is a bug, not "unfulfilled": it throws instead of defaulting.
 */
export function factsOfOrder(
  byOrder: ReadonlyMap<string, OrderFulfilmentFacts>,
  orderId: string,
): OrderFulfilmentFacts {
  const found = byOrder.get(orderId);
  if (found === undefined) {
    throw new UnexpectedError(`Fulfilment facts are missing for order ${orderId}`);
  }
  return found;
}

/** The Unfulfilled tab: units still to allocate, OR legacy data that needs a human (shown with its warning). */
export function inUnfulfilledView(facts: OrderFulfilmentFacts): boolean {
  return (
    facts.quantities.totals.knownRemainingToAllocate > 0 ||
    facts.quantities.blockedProductRefs.length > 0
  );
}

/** Home "Orders to fulfill": units still to allocate on known lines (never a guessed remaining). */
export function countsAsToFulfil(facts: OrderFulfilmentFacts): boolean {
  return facts.quantities.totals.knownRemainingToAllocate > 0;
}

/** Blocked legacy data with nothing known to allocate: in the tab, counted separately on Home, never a false zero. */
export function needsReview(facts: OrderFulfilmentFacts): boolean {
  return (
    facts.quantities.blockedProductRefs.length > 0 &&
    facts.quantities.totals.knownRemainingToAllocate === 0
  );
}

/**
 * The wire summary of the facts: `fulfilledUnits` = SHIPPED units (never allocated, never committed stock;
 * `null` when a blocked legacy product makes it unknown), `totalUnits` = ordered units, and the distinct
 * warning CODES (no ids). New API responses always send all three.
 */
export function fulfilmentSummaryOf(facts: OrderFulfilmentFacts): {
  readonly fulfilledUnits: number | null;
  readonly totalUnits: number;
  readonly fulfillmentWarnings: readonly string[];
} {
  const { totals, warnings } = facts.quantities;
  return {
    fulfilledUnits: totals.shippedUnits,
    totalUnits: totals.orderedUnits,
    fulfillmentWarnings: [...new Set(warnings.map((warning) => warning.code))].sort(),
  };
}
