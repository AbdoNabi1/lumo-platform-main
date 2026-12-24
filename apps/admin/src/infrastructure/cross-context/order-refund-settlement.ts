import {
  computeOrderQuantities,
  quantityFulfilmentOf,
  type FulfillmentOrder,
  type FulfillmentOrderRepository,
} from "@platform/fulfillment";
import type { OrderUnits, ReleaseOrderUnits } from "@platform/inventory";
import type {
  OrderRefundRequest,
  OrderRefundRequestRepository,
  OrderRepository,
} from "@platform/orders";
import { refundHoldsCapacity, type RefundCapacityRow } from "@platform/payments";
import type { LockedOrderState } from "./order-stock-cleanup";

/** How long a request may wait for its refund to appear in Payments: as long as an unsent refund holds money. */
const REQUEST_WITHOUT_REFUND_MS = 60_000;

/** One refund of the order's payment, as Payments lists it. */
export interface RefundFact extends RefundCapacityRow {
  readonly idempotencyKey?: string | undefined;
}

export interface OrderRefundSettlementDeps {
  readonly requests: Pick<OrderRefundRequestRepository, "findByKey" | "listByOrder" | "settle">;
  readonly orders: Pick<OrderRepository, "findById">;
  readonly fulfilments: Pick<FulfillmentOrderRepository, "findAllByOrderRef">;
  readonly ledger: {
    findOrderShipments(
      fulfillmentOrderId: string,
      tenantId: string,
      tx: unknown,
    ): Promise<readonly unknown[]>;
  };
  readonly release: Pick<ReleaseOrderUnits, "executeIn">;
  /** FIRST statement of every method. Production: `lockOrderForStock`. */
  readonly lockOrder: (tx: unknown, tenantId: string, orderId: string) => Promise<LockedOrderState>;
}

export interface SettleRefundRequest {
  readonly tenantId: string;
  readonly orderId: string;
  readonly refundKey: string;
  /** `done`: the refund was paid. `void`: it is PROVEN unpaid. */
  readonly to: "done" | "void";
  readonly at: Date;
}

export type SettleRefundOutcome =
  | { readonly settled: true; readonly releasedUnits: number }
  | { readonly settled: false; readonly reason: "order_not_found" | "no_request" | "unchanged" };

/**
 * Wave 3b-2b: the ONE place that turns the outcome of a refund's money into the state of the request staff made,
 * and puts the unshipped units of a PAID refund back on sale. Used by the refund route, by the worker (from the
 * Payments events) and before an order is refunded or fulfilled again, so it may run several times for one refund:
 * the request's compare-and-set lets exactly one of them free the units.
 *
 * It never opens a transaction: the caller's tenant transaction holds the state change and the stock together, and
 * any error rolls both back.
 */
export class OrderRefundSettlement {
  constructor(private readonly deps: OrderRefundSettlementDeps) {}

  async settle(input: SettleRefundRequest, tx: unknown): Promise<SettleRefundOutcome> {
    const { tenantId, orderId, refundKey, to, at } = input;
    const lock = await this.deps.lockOrder(tx, tenantId, orderId);
    if (!lock.exists) return { settled: false, reason: "order_not_found" };
    const request = await this.deps.requests.findByKey(refundKey, tenantId, tx);
    // A refund nobody asked for on the refund page (a return, an older build) has no request.
    if (request === null || request.orderId.toLowerCase() !== orderId.toLowerCase()) {
      return { settled: false, reason: "no_request" };
    }
    return this.move(request, to, at, tenantId, tx);
  }

  /**
   * Settles every request of the order whose outcome Payments already knows: paid (also one thought unpaid), failed,
   * or never sent and too old to be sent. One that was sent and not confirmed stays open. `now` is when `refunds` was READ, just
   * before the lock: a request made since then is younger than the limit and is left alone.
   */
  async reconcile(
    input: {
      readonly tenantId: string;
      readonly orderId: string;
      readonly refunds: readonly RefundFact[];
      readonly now: Date;
    },
    tx: unknown,
  ): Promise<{ readonly settled: number }> {
    const { tenantId, orderId, refunds, now } = input;
    const lock = await this.deps.lockOrder(tx, tenantId, orderId);
    if (!lock.exists) return { settled: 0 };
    let settled = 0;
    for (const request of await this.deps.requests.listByOrder(orderId, tenantId, tx)) {
      if (request.state === "done") continue;
      const to = outcomeOf(request, refunds, now);
      if (to === undefined) continue;
      if ((await this.move(request, to, now, tenantId, tx)).settled) settled += 1;
    }
    return { settled };
  }

  private async move(
    request: OrderRefundRequest,
    to: "done" | "void",
    at: Date,
    tenantId: string,
    tx: unknown,
  ): Promise<SettleRefundOutcome> {
    if (!(await this.deps.requests.settle(request.id, to, at, tenantId, tx))) {
      return { settled: false, reason: "unchanged" };
    }
    const releasedUnits = to === "done" ? await this.release(request, tenantId, tx) : 0;
    return { settled: true, releasedUnits };
  }

  private async release(
    request: OrderRefundRequest,
    tenantId: string,
    tx: unknown,
  ): Promise<number> {
    const given = new Map(
      request.lines
        .filter((line) => line.from === "unfulfilled")
        .map((line) => [line.orderItemId.toLowerCase(), line.quantity]),
    );
    if (given.size === 0) return 0;
    // Read AFTER the state change, so the lines are net of this refund too (a void one had given its units back).
    const order = await this.deps.orders.findById(request.orderId, tenantId, tx);
    if (order === null) throw new Error("the refunded order cannot be read");
    const left = computeOrderQuantities(
      order.items.map((item) => ({
        orderItemRef: item.id.toString(),
        productRef: item.snapshot.productId,
        variantRef: item.snapshot.variantRef ?? null,
        quantity: item.quantity,
      })),
      (await this.leftStock(request.orderId, tenantId, tx)).map(quantityFulfilmentOf),
    );
    const leftUnits = new Map(
      left.lines.map((line) => [line.orderItemRef, line.shippedUnits ?? 0]),
    );
    const units: OrderUnits[] = order.items.map((item) => {
      const ref = item.id.toString();
      return {
        productId: item.snapshot.productId,
        variantId: item.snapshot.variantRef ?? null,
        quantity: given.get(ref.toLowerCase()) ?? 0,
        stillNeeded: Math.max(0, item.netQuantity - (leftUnits.get(ref) ?? 0)),
      };
    });
    const released = await this.deps.release.executeIn(
      { tenantId, orderRef: request.orderId, units },
      tx,
    );
    if (!released.ok) throw released.error;
    return released.value.releasedUnits;
  }

  /**
   * The fulfilments whose units already LEFT the stock count (a ledger row proves it). One that was dispatched a
   * moment ago still holds its reservation until the worker commits it, so its units are still needed.
   */
  private async leftStock(
    orderId: string,
    tenantId: string,
    tx: unknown,
  ): Promise<readonly FulfillmentOrder[]> {
    const left: FulfillmentOrder[] = [];
    for (const one of await this.deps.fulfilments.findAllByOrderRef(orderId, tenantId, tx)) {
      const rows = await this.deps.ledger.findOrderShipments(one.id.toString(), tenantId, tx);
      if (rows.length > 0) left.push(one);
    }
    return left;
  }
}

function outcomeOf(
  request: OrderRefundRequest,
  refunds: readonly RefundFact[],
  now: Date,
): "done" | "void" | undefined {
  const refund = refunds.find((one) => one.idempotencyKey === request.refundKey);
  if (refund === undefined) {
    const age = now.getTime() - request.createdAt.getTime();
    return age >= REQUEST_WITHOUT_REFUND_MS ? "void" : undefined;
  }
  if (refund.status === "completed") return "done";
  return refundHoldsCapacity(refund, now) ? undefined : "void";
}
