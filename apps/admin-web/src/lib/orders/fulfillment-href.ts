import type { PartialMode } from "./partial-mode";

/**
 * Where the work continues once a fulfilment exists: the CREATED fulfilment's own page — never "the newest"
 * (a concurrent create by another staff member must not redirect this merchant to somebody else's). An old API
 * has no per-fulfilment route, so there (`unsupported`) the old singular screen is the only place to go.
 * Pure and client-safe.
 */
export function fulfillmentHref(
  orderId: string,
  fulfillmentOrderId: string,
  mode: PartialMode,
): string {
  return mode === "unsupported"
    ? `/orders/${orderId}/fulfillment`
    : `/orders/${orderId}/fulfillments/${fulfillmentOrderId}`;
}
