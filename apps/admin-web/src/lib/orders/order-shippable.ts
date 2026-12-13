/**
 * Whether the page should still offer "Mark as shipped" for this order (wave 3b-1b). The API is the judge
 * (409 `ORDER_NOT_OPEN` for a cancelled or closed order, 409 `PAYMENT_REFUNDED` for a refunded one); this
 * only keeps a control the API is certain to refuse off the screen. Mirrors the "Fulfill items" rule of
 * the order's fulfillment card: an order that is over, or fully refunded, has nothing left to ship.
 */
const ENDED_ORDER_STATUSES: ReadonlySet<string> = new Set(["cancelled", "closed", "refunded"]);

export function orderAllowsManualShipping(order: {
  readonly status: string;
  readonly paymentStatus: string;
}): boolean {
  return !ENDED_ORDER_STATUSES.has(order.status) && order.paymentStatus !== "refunded";
}
