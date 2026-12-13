import type { OrderLineFact, OrderLinesPort } from "@platform/fulfillment";
import type { OrderRepository } from "@platform/orders";

/**
 * Wave 3b-1b-2: Fulfillment's {@link OrderLinesPort} over the Orders REPOSITORY, read inside the
 * caller's (already scoped and Orders-row-locked) transaction. It never calls the Orders controller:
 * that would open a second transaction while the lock is held in the first, so the lines the
 * capacity check sees would not be the ones that were locked.
 *
 * `PrismaOrderRepository.findById` reuses a given `tx` and only scopes itself when none is passed.
 * Another tenant's order answers `null` (the repository is tenant-filtered), never "no lines"; any
 * other failure propagates so unavailable facts stop the create instead of reading as an empty order.
 */
export class OrdersTxLinesAdapter implements OrderLinesPort {
  private readonly orders: Pick<OrderRepository, "findById">;

  constructor(orders: Pick<OrderRepository, "findById">) {
    this.orders = orders;
  }

  async linesOfInTx(
    orderRef: string,
    tenantId: string,
    tx: unknown,
  ): Promise<readonly OrderLineFact[] | null> {
    const order = await this.orders.findById(orderRef, tenantId, tx);
    if (order === null) return null;
    return order.items.map((item) => ({
      orderItemRef: item.id.toString(),
      productRef: item.snapshot.productId,
      variantRef: item.snapshot.variantRef ?? null,
      quantity: item.quantity,
    }));
  }
}
