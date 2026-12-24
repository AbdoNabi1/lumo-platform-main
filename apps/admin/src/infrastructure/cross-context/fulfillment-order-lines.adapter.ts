import type { Clock } from "@platform/contracts";
import type { OrderLineFact, OrderLinesPort } from "@platform/fulfillment";
import {
  netLinesOf,
  type OrderRefundRequestRepository,
  type OrderRepository,
} from "@platform/orders";
import type { PaymentIntentRepository } from "@platform/payments";
import type { OrderRefundSettlement } from "./order-refund-settlement";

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
    // Units refunded before they shipped are not the order's any more: nobody may fulfil them.
    return order === null ? null : netLinesOf(order);
  }
}

export interface RefundSettlingOrderLinesDeps {
  readonly lines: OrderLinesPort;
  readonly requests: Pick<OrderRefundRequestRepository, "listByOrder">;
  readonly orders: Pick<OrderRepository, "findById">;
  readonly intents: Pick<PaymentIntentRepository, "findById">;
  readonly settlement: Pick<OrderRefundSettlement, "reconcile">;
  readonly clock: Clock;
}

/**
 * Wave 3b-2b: before units are given to a fulfilment, a refund that was asked for and whose money is already
 * decided is closed, so units of one that never left are not kept from the parcel. In the caller's locked
 * transaction, and only when the order has such a refund.
 */
export class RefundSettlingOrderLines implements OrderLinesPort {
  constructor(private readonly deps: RefundSettlingOrderLinesDeps) {}

  async linesOfInTx(
    orderRef: string,
    tenantId: string,
    tx: unknown,
  ): Promise<readonly OrderLineFact[] | null> {
    const { requests, orders, intents, settlement, clock, lines } = this.deps;
    const asked = await requests.listByOrder(orderRef, tenantId, tx);
    if (asked.some((request) => request.state === "open")) {
      const paymentRef = (await orders.findById(orderRef, tenantId, tx))?.paymentRef;
      const intent =
        paymentRef === undefined ? null : await intents.findById(paymentRef, tenantId, tx);
      // Without the payment nothing is known about the money: the units stay held.
      if (intent !== null) {
        const now = clock.now();
        const { refunds } = intent;
        await settlement.reconcile({ tenantId, orderId: orderRef, refunds, now }, tx);
      }
    }
    return lines.linesOfInTx(orderRef, tenantId, tx);
  }
}
