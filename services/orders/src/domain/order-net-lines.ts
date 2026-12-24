import type { Order } from "./order";
import type { OrderLineSummary } from "./order-repository";

/**
 * The lines an order still asks for: units refunded before they shipped are gone, and a line with none left
 * is not listed. Everything that fulfils, ships or reserves reads these; an order can have no lines left.
 */
export function netLinesOf(order: Pick<Order, "items">): readonly OrderLineSummary[] {
  return order.items.flatMap((item) =>
    item.netQuantity === 0
      ? []
      : [
          {
            orderItemRef: item.id.toString(),
            productRef: item.snapshot.productId,
            variantRef: item.snapshot.variantRef ?? null,
            quantity: item.netQuantity,
          },
        ],
  );
}
