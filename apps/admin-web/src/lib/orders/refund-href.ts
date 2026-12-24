/**
 * Wave 3b-2b — the refund page of an order, or `undefined` for one without a linked payment: there is no money there for
 * the page to return, only a refund to record. Client-safe.
 */
export function refundHref(order: {
  readonly id: string;
  readonly paymentRef?: string | null;
}): string | undefined {
  return order.paymentRef ? `/orders/${order.id}/refund` : undefined;
}
