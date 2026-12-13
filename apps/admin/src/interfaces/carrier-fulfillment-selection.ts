import {
  carrierAvailability,
  computeOrderQuantities,
  quantityFulfilmentOf,
  type CarrierRefusalReason,
  type FulfillmentOrder,
  type OrderQuantities,
  type QuantityOrderLine,
} from "@platform/fulfillment";
import type { ShippableOrder } from "../carrier-shipping/ports";

/** The refusal reasons the carrier VIEW exposes (anything else, e.g. an empty order, is just `canShip=false`). */
export type CarrierShipRefusal =
  "CARRIER_PARTIAL_UNSUPPORTED" | "LEGACY_FULFILMENT_AMBIGUOUS" | "ORDER_NOT_OPEN";

const VIEW_REFUSALS: ReadonlySet<CarrierRefusalReason> = new Set<CarrierRefusalReason>([
  "CARRIER_PARTIAL_UNSUPPORTED",
  "LEGACY_FULFILMENT_AMBIGUOUS",
  "ORDER_NOT_OPEN",
]);

/**
 * Which fulfilment the carrier surfaces (view, AWB print) DISPLAY — never "the newest": a newer manual or
 * cancelled row must not hide an existing carrier label, and the wrong AWB must never be printed.
 *
 *  1. consuming fulfilments carrying a carrier label (`carrierReference`) → the LAST of them;
 *  2. else the single consuming fulfilment, when exactly one;
 *  3. else the last of the list (history); empty ⇒ `null`.
 *
 * `list` is oldest first (the Fulfillment list order). This is DISPLAY selection only: whether a shipment may
 * START is the separate {@link carrierViewOf}`.canShip` rule (review-2 #5).
 */
export function selectCarrierFulfilment(
  list: readonly FulfillmentOrder[],
  q: OrderQuantities,
): FulfillmentOrder | null {
  const consuming = new Set(q.consumingIds);
  const labelled = list.filter(
    (fulfilment) =>
      consuming.has(fulfilment.id.toString()) && fulfilment.carrierReference !== undefined,
  );
  const lastLabelled = labelled.at(-1);
  if (lastLabelled !== undefined) return lastLabelled;
  const live = list.filter((fulfilment) => consuming.has(fulfilment.id.toString()));
  const [only] = live;
  if (live.length === 1 && only !== undefined) return only;
  return list.at(-1) ?? null;
}

export interface CarrierView {
  /** The fulfilment to display / print (see {@link selectCarrierFulfilment}); `null` when none exists. */
  readonly selected: FulfillmentOrder | null;
  /** ELIGIBILITY to start a Bosta shipment (the same rule `EnsureCarrierTarget` applies under the lock). */
  readonly canShip: boolean;
  readonly shipRefusal: CarrierShipRefusal | null;
}

/** One read of the order's lines + EVERY fulfilment → selection and the eligibility verdict, from one rule. */
export function carrierViewOf(
  order: Pick<ShippableOrder, "open" | "items">,
  list: readonly FulfillmentOrder[],
): CarrierView {
  const lines: QuantityOrderLine[] = order.items.map((item) => ({
    orderItemRef: item.orderItemRef,
    productRef: item.productId,
    variantRef: item.variantId,
    quantity: item.quantity,
  }));
  const facts = list.map(quantityFulfilmentOf);
  const q = computeOrderQuantities(lines, facts);
  const verdict = carrierAvailability(q, lines, facts, { orderOpen: order.open });
  const reason = verdict.reason;
  return {
    selected: selectCarrierFulfilment(list, q),
    canShip: verdict.allowed,
    shipRefusal:
      reason !== null && VIEW_REFUSALS.has(reason) ? (reason as CarrierShipRefusal) : null,
  };
}
