import { revalidatePath } from "next/cache";

/**
 * Wave 3b-1b-2 (R7) — every screen that shows fulfilment truth, revalidated after EVERY write that reached the
 * API, a refusal or a throw included (a refused or timed-out write can still have changed state, and the page
 * the merchant is looking at is then stale): the orders list, the order page, the old fulfilment route, the
 * exact per-fulfilment route (when the id is known), the shipment screen, Home (its "Orders to fulfill" KPI)
 * and Analytics. Server-only (`next/cache`).
 *
 * A shipment write knows its shipment, not always the fulfilment it belongs to: `anyFulfilment` then revalidates the
 * per-fulfilment route PATTERN, so a stale per-id page can never survive the write.
 */
export function revalidateFulfilmentScreens(
  orderIds: string | readonly string[],
  fulfillmentId?: string,
  options: { readonly anyFulfilment?: boolean } = {},
): void {
  const ids = typeof orderIds === "string" ? [orderIds] : orderIds;
  revalidatePath("/orders");
  for (const orderId of ids) {
    revalidatePath(`/orders/${orderId}`);
    // The old route (it redirects once fulfilments exist) and the exact per-fulfilment route.
    revalidatePath(`/orders/${orderId}/fulfillment`);
    if (fulfillmentId !== undefined && fulfillmentId.length > 0) {
      revalidatePath(`/orders/${orderId}/fulfillments/${fulfillmentId}`);
    }
    // A shipment mirror changes the fulfilment status, and the Shipping screen resolves through it.
    revalidatePath(`/orders/${orderId}/shipment`);
  }
  if (options.anyFulfilment === true) {
    revalidatePath("/orders/[orderId]/fulfillments/[fulfillmentId]", "page");
  }
  // Home's "Orders to fulfill" count and the sales analytics read the same truth.
  revalidatePath("/");
  revalidatePath("/analytics");
}
