import { fetchFulfillmentsByOrder, type FulfillmentDetailDto } from "@/lib/api/fulfillment";
import type { OrderDetailDto } from "@/lib/api/orders";
import { fetchShipmentByFulfillment, type FetchShipmentResult } from "@/lib/api/shipping";
import { partialMode } from "@/lib/orders/partial-mode";

/**
 * Wave 3b-1b-2 (Sol review 2 #5) — shipment DISPLAY is separate from permission to START a shipment.
 *
 * - Every fulfilment's existing shipment is shown and managed, whatever the order's capability says.
 * - A generic "Open a shipment" is offered on exactly ONE fulfilment: the whole-order target the server names in
 *   `canUseWholeOrderCarrier` (`allowed` with `targetFulfillmentId` equal to that fulfilment). An explicit id
 *   (a URL, a hidden field) never widens that rule, and a browser never infers a target from the order's status
 *   or from "the newest fulfilment".
 * - An older API (`unsupported`) has no capability: its single fulfilment keeps today's behaviour.
 */
export function canStartShipmentOn(order: OrderDetailDto, fulfillmentId: string): boolean {
  if (partialMode(order) === "unsupported") return true;
  const target = order.fulfillment?.canUseWholeOrderCarrier;
  return target !== undefined && target.allowed && target.targetFulfillmentId === fulfillmentId;
}

/** The server's reason a whole-order shipment cannot start (null when it can, or on an older API). */
export function shipmentStartRefusal(order: OrderDetailDto): string | null {
  if (partialMode(order) === "unsupported") return null;
  const target = order.fulfillment?.canUseWholeOrderCarrier;
  if (target === undefined || target.allowed) return null;
  return target.reason ?? "CARRIER_PARTIAL_UNSUPPORTED";
}

export interface FulfilmentShipment {
  readonly fulfillment: FulfillmentDetailDto;
  readonly shipment: FetchShipmentResult;
}

export type ShipmentsOfOrder =
  | { readonly outcome: "ok"; readonly entries: readonly FulfilmentShipment[] }
  | { readonly outcome: "unauthorized" | "not_found" | "error" };

/**
 * Every fulfilment of the order (oldest first) with the shipment read for each. A failed list read is its own
 * outcome — never "no fulfilments" — and a failed shipment read stays on its entry, so one bad read neither hides
 * the others nor reads as "no shipment".
 */
export async function loadShipmentsOfOrder(orderId: string): Promise<ShipmentsOfOrder> {
  const list = await fetchFulfillmentsByOrder(orderId);
  if (list.outcome !== "ok") return { outcome: list.outcome };
  const entries = await Promise.all(
    list.fulfillments.map(async (fulfillment) => ({
      fulfillment,
      shipment: await fetchShipmentByFulfillment(fulfillment.id),
    })),
  );
  return { outcome: "ok", entries };
}
