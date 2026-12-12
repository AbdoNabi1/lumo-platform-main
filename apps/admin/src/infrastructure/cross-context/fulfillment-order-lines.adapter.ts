import type { OrderLineFact, OrderLinesPort } from "@platform/fulfillment";
import type { Order, OrderController } from "@platform/orders";

/**
 * Wave 3b-1b: Fulfillment's {@link OrderLinesPort} over the Orders controller — the authoritative
 * order lines the refs on a new fulfilment's items are validated against. The tenant comes from the
 * caller's context, so another tenant's order answers 404 → `null` (never "no lines").
 *
 * Any non-200/404 answer throws: unavailable facts must stop the create, never read as an order with
 * no lines (which would silently drop the refs' validation).
 */
export class OrdersLinesAdapter implements OrderLinesPort {
  private readonly orders: Pick<OrderController, "getOrder">;

  constructor(orders: Pick<OrderController, "getOrder">) {
    this.orders = orders;
  }

  async linesOf(orderRef: string, tenantId: string): Promise<readonly OrderLineFact[] | null> {
    const response = await this.orders.getOrder({ tenantId, orderId: orderRef });
    if (response.status === 404) return null;
    if (response.status !== 200) {
      throw new Error(`order lines unavailable (status ${response.status})`);
    }
    const order = response.body as Order;
    return order.items.map((item) => ({
      orderItemRef: item.id.toString(),
      productRef: item.snapshot.productId,
      variantRef: item.snapshot.variantRef ?? null,
      quantity: item.quantity,
    }));
  }
}
