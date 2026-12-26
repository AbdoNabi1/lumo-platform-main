import {
  computeOrderQuantities,
  quantityFulfilmentOf,
  type FulfillmentOrder,
  type FulfillmentOrderRepository,
} from "@platform/fulfillment";
import {
  netLineAmounts,
  netLinesOf,
  unitsAmount,
  type Order,
  type OrderRefundRequest,
  type OrderRefundRequestLine,
  type OrderRefundRequestRepository,
  type OrderRepository,
} from "@platform/orders";
import {
  canonicalRef,
  computeReturnCapacity,
  type ReturnListing,
  type ReturnRequestRepository,
} from "@platform/returns";
import type { OrderRefundRestock, RefundRestockOptions } from "./order-refund-restock";
import type { OrderRefundSettlement, RefundFact } from "./order-refund-settlement";
import type { OrderRefAliasReader } from "./returns-order-facts.adapter";

/** What staff may still refund of one order line, and why not more. */
export interface RefundableLine {
  readonly orderItemId: string;
  readonly name: string;
  readonly variantTitle: string | null;
  readonly unitPriceMinor: number;
  readonly ordered: number;
  /** What was paid for the whole line: a suggestion, see `netLineAmounts`. */
  readonly netMinor: number;
  /** Units earlier refunds took, wherever they were. */
  readonly refunded: number;
  /** The most that can be chosen among units that have not shipped. */
  readonly unfulfilled: number;
  /** The most that can be chosen among units already with the customer. */
  readonly fulfilled: number;
  /** Units on a fulfilment that has not shipped: cancel it first. */
  readonly inOpenFulfilment: number;
  /** Units on a return: that return refunds them. */
  readonly onReturn: number;
  /** `false`: the line's records disagree, so its units cannot be chosen; the amount still can. */
  readonly exact: boolean;
  /** Where the units already with the customer can go back to. Absent when there are none to choose. */
  readonly restock?: RefundRestockOptions;
}

export interface RefundableOrder {
  readonly order: Order;
  readonly lines: readonly RefundableLine[];
  readonly shipping: { readonly paidMinor: number; readonly refundedMinor: number };
}

/** The limits of a refund's lines (P5). Pure; the one rule behind the page and the refund itself. */
export function refundableLinesOf(
  order: Order,
  fulfilments: readonly FulfillmentOrder[],
  returns: ReturnListing,
): readonly RefundableLine[] {
  const quantities = computeOrderQuantities(
    netLinesOf(order),
    fulfilments.map(quantityFulfilmentOf),
  );
  const byLine = new Map(quantities.lines.map((line) => [line.orderItemRef, line]));
  const capacity = computeReturnCapacity(
    {
      lines: order.items.map((item) => ({
        orderItemRef: item.id.toString(),
        productRef: item.snapshot.productId,
        variantRef: item.snapshot.variantRef ?? null,
        quantity: item.returnableQuantity,
      })),
    },
    returns.returns,
    { unreadable: returns.unreadable },
  );
  const claims = new Map(capacity.lines.map((line) => [line.orderItemRef, line]));
  const { totals } = order;
  const paid = netLineAmounts(
    order.items.map((item) => ({
      orderItemId: item.id.toString(),
      unitPriceMinor: item.snapshot.unitPrice.amountMinor,
      quantity: item.quantity,
      discountMinor: item.discountMinor,
    })),
    {
      discountMinor: totals?.discountMinor ?? 0,
      taxMinor: totals?.taxMinor ?? 0,
      taxIncluded: totals?.taxIncluded ?? false,
      shippingMinor: totals?.shippingMinor ?? 0,
      shippingDiscountMinor: totals?.shippingDiscountMinor ?? 0,
    },
  );
  return order.items.map((item) => {
    const orderItemId = item.id.toString();
    // A line refunded whole before it shipped is not among the net lines: nothing of it is left.
    const units = byLine.get(orderItemId);
    const claim = claims.get(canonicalRef(orderItemId));
    const exact = (units === undefined || units.state === "exact") && claim?.blocked === false;
    const onReturn = claim?.committed ?? 0;
    const available = claim?.available ?? 0;
    return {
      orderItemId,
      name: item.snapshot.name,
      variantTitle: item.snapshot.variantTitle ?? null,
      unitPriceMinor: item.snapshot.unitPrice.amountMinor,
      ordered: item.quantity,
      netMinor: paid.get(orderItemId) ?? 0,
      refunded: item.refunded.unfulfilled + item.refunded.fulfilled,
      // `available` caps it: a return made before the units shipped already claims them.
      unfulfilled: exact ? Math.min(units?.remainingToAllocate ?? 0, available) : 0,
      fulfilled: exact
        ? Math.max(0, (units?.shippedUnits ?? 0) - item.refunded.fulfilled - onReturn)
        : 0,
      inOpenFulfilment: units?.allocatedUnshippedUnits ?? 0,
      onReturn,
      exact,
    };
  });
}

export interface NewRefundRequest extends Omit<
  OrderRefundRequest,
  "state" | "settledAt" | "lines"
> {
  readonly lines: readonly (Omit<OrderRefundRequestLine, "amountMinor" | "restock"> & {
    /** The stock row these units go back to; absent: they are not put back. */
    readonly restockItemId?: string | undefined;
  })[];
}

export type ReserveRefundOutcome =
  | { readonly reserved: true; readonly request: OrderRefundRequest }
  | { readonly reserved: false; readonly reason: "order_not_found" }
  /** This attempt was stored before: the caller answers from it (or refuses other content). */
  | {
      readonly reserved: false;
      readonly reason: "attempt_exists";
      readonly request: OrderRefundRequest;
    }
  | {
      readonly reserved: false;
      readonly reason: "quantities_changed";
      readonly lines: readonly RefundableLine[];
    }
  /** Some units cannot go back where staff chose; `lines` say what can. */
  | {
      readonly reserved: false;
      readonly reason: "restock_unavailable";
      readonly lines: readonly RefundableLine[];
    }
  | {
      readonly reserved: false;
      readonly reason: "amount_too_high";
      readonly refundableMinor: number;
    }
  | {
      readonly reserved: false;
      readonly reason: "shipping_too_high";
      readonly shippingMinor: number;
    };

export interface OrderRefundRequestsDeps {
  readonly settlement: Pick<OrderRefundSettlement, "reconcile">;
  readonly restock: Pick<OrderRefundRestock, "optionsFor" | "place">;
  readonly requests: Pick<
    OrderRefundRequestRepository,
    "insertIfAbsent" | "findById" | "listByOrder"
  >;
  readonly orders: Pick<OrderRepository, "findById">;
  readonly fulfilments: Pick<FulfillmentOrderRepository, "findAllByOrderRefs">;
  readonly aliases: OrderRefAliasReader;
  readonly returns: Pick<ReturnRequestRepository, "listByOrderTolerant">;
}

/**
 * Wave 3b-2b: stores what staff chose for a refund BEFORE any money moves. Never opens a transaction: the caller's
 * tenant transaction is one lock, one set of facts and one insert, so two people cannot take the same units.
 */
export class OrderRefundRequests {
  constructor(private readonly deps: OrderRefundRequestsDeps) {}

  /** What can be refunded now. `null`: not this shop's order. A failed read throws, never "nothing refunded". */
  async read(tenantId: string, orderId: string, tx: unknown): Promise<RefundableOrder | null> {
    const canonical = orderId.toLowerCase();
    const order = await this.deps.orders.findById(canonical, tenantId, tx);
    if (order === null) return null;
    const refs = await this.deps.aliases.aliasesOf(tenantId, canonical, tx);
    const byRef = await this.deps.fulfilments.findAllByOrderRefs(refs, tenantId, tx);
    const returns = await this.deps.returns.listByOrderTolerant(canonical, tenantId, tx);
    const requests = await this.deps.requests.listByOrder(canonical, tenantId, tx);
    const lines = refundableLinesOf(order, [...byRef.values()].flat(), returns);
    const restock = await this.deps.restock.optionsFor(
      tenantId,
      order,
      lines.filter((line) => line.fulfilled > 0).map((line) => line.orderItemId),
      tx,
    );
    return {
      order,
      lines: lines.map((line) => {
        const options = restock.get(line.orderItemId);
        return options === undefined ? line : { ...line, restock: options };
      }),
      shipping: {
        paidMinor: Math.max(
          0,
          (order.totals?.shippingMinor ?? 0) - (order.totals?.shippingDiscountMinor ?? 0),
        ),
        // An open request may have been paid, so its shipping counts too.
        refundedMinor: requests
          .filter((request) => request.state !== "void")
          .reduce((total, request) => total + request.shippingMinor, 0),
      },
    };
  }

  /**
   * `refundableMinor` and `refunds` are the money facts, read just before this transaction at `now`; Payments checks
   * the balance again when the refund is sent.
   */
  async reserve(
    input: {
      readonly tenantId: string;
      readonly request: NewRefundRequest;
      readonly refundableMinor: number;
      readonly refunds: readonly RefundFact[];
      readonly now: Date;
    },
    tx: unknown,
  ): Promise<ReserveRefundOutcome> {
    const { tenantId, request, refundableMinor, refunds, now } = input;
    const { orderId } = request;
    // Takes the order lock first, and frees what older refunds no longer hold.
    await this.deps.settlement.reconcile({ tenantId, orderId, refunds, now }, tx);
    const known = await this.deps.requests.findById(request.id, tenantId, tx);
    if (known !== null) return { reserved: false, reason: "attempt_exists", request: known };
    const facts = await this.read(tenantId, orderId, tx);
    if (facts === null) return { reserved: false, reason: "order_not_found" };

    const byId = new Map(facts.lines.map((line) => [line.orderItemId.toLowerCase(), line]));
    const taken = new Map<string, number>();
    const lines: OrderRefundRequestLine[] = [];
    const goBack: { orderItemId: string; quantity: number; itemId: string }[] = [];
    for (const { orderItemId, from, quantity, restockItemId } of request.lines) {
      const line = byId.get(orderItemId.toLowerCase());
      if (line === undefined || quantity > line[from]) {
        return { reserved: false, reason: "quantities_changed", lines: facts.lines };
      }
      const before = taken.get(line.orderItemId) ?? line.refunded;
      taken.set(line.orderItemId, before + quantity);
      lines.push({
        orderItemId: line.orderItemId,
        from,
        quantity,
        amountMinor: unitsAmount(line.netMinor, line.ordered, before, quantity),
      });
      if (restockItemId === undefined) continue;
      if (from !== "fulfilled") {
        return { reserved: false, reason: "restock_unavailable", lines: facts.lines };
      }
      goBack.push({ orderItemId: line.orderItemId, quantity, itemId: restockItemId });
    }
    const shippingLeft = Math.max(0, facts.shipping.paidMinor - facts.shipping.refundedMinor);
    if (request.shippingMinor > shippingLeft) {
      return { reserved: false, reason: "shipping_too_high", shippingMinor: shippingLeft };
    }
    if (request.amountMinor > refundableMinor) {
      return { reserved: false, reason: "amount_too_high", refundableMinor };
    }
    const places =
      goBack.length === 0
        ? new Map<string, never>()
        : await this.deps.restock.place(tenantId, facts.order, request, goBack, tx);
    if (places === null) {
      return { reserved: false, reason: "restock_unavailable", lines: facts.lines };
    }
    const stored: OrderRefundRequest = {
      ...request,
      lines: lines.map((line) => {
        const place = line.from === "fulfilled" ? places.get(line.orderItemId) : undefined;
        return place === undefined ? line : { ...line, restock: { ...place, quantity: null } };
      }),
      state: "open",
      settledAt: null,
    };
    if (!(await this.deps.requests.insertIfAbsent(stored, tenantId, tx))) {
      throw new Error("the refund request was stored by another transaction");
    }
    return { reserved: true, request: stored };
  }
}
