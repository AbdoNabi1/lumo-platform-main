import type { Dictionary } from "@/messages/en";

/** The dictionary key (`orderPage.refundSource.*`) a recorded refund's source is shown with. */
export type RefundSourceLabelKey = keyof Dictionary["orderPage"]["refundSource"];

/**
 * ONE mapping from the API's refund source to the label key, so a source the web does not know yet
 * reads "Earlier refund" instead of a raw string. `event` is a Payments refund the consumer saw, so
 * it reads "From payments"; `backfill` and `legacy_order` are history from before the record.
 */
export function refundSourceLabelKey(source: string): RefundSourceLabelKey {
  switch (source) {
    case "order_route":
      return "order_route";
    case "returns":
      return "returns";
    case "payments_route":
    case "event":
      return "payments";
    default:
      return "earlier";
  }
}

export function refundSourceLabel(source: string, t: Dictionary): string {
  return t.orderPage.refundSource[refundSourceLabelKey(source)];
}
