import { describe, expect, it } from "vitest";
import { placeOrderWithLines } from "../testing/order-lines-fixture";
import { id } from "../testing/order-refund-fixture";
import { refundRequest } from "../testing/order-refund-request-fixture";
import { Order } from "./order";
import { OrderItem, type RefundedUnits } from "./order-item";
import { netLinesOf } from "./order-net-lines";
import { refundedUnitsOf, type OrderRefundRequestLine } from "./order-refund-request";

const [A, B] = [id(71), id(72)];
const placed = () =>
  placeOrderWithLines(
    id(90),
    "ORD-1",
    [
      { id: A, productRef: "p-1", quantity: 5, variantRef: "v-1" },
      { id: B, productRef: "p-2", quantity: 1 },
    ],
    id(91),
  );
const units = (entries: Record<string, Partial<RefundedUnits>>) =>
  new Map(
    Object.entries(entries).map(([line, taken]) => [
      line,
      { unfulfilled: 0, fulfilled: 0, ...taken },
    ]),
  );
const line = (
  orderItemId: string,
  from: OrderRefundRequestLine["from"],
  quantity: number,
): OrderRefundRequestLine => ({ orderItemId, from, quantity, amountMinor: 0 });

describe("an order after refunds", () => {
  it("keeps what was ordered and its total; only what is left to ship or return changes", () => {
    const order = placed().withRefundedUnits(units({ [A]: { unfulfilled: 2, fulfilled: 1 } }));
    const [first, second] = order.items;
    expect(first).toMatchObject({ quantity: 5, netQuantity: 3, returnableQuantity: 2 });
    expect(second).toMatchObject({ quantity: 1, netQuantity: 1, returnableQuantity: 1 });
    expect(order.totalAmount().amountMinor).toBe(placed().totalAmount().amountMinor);
    expect(order.version).toBe(placed().version);
    expect(order.history.map((event) => event.type)).toEqual(["placed"]);
  });

  it("lists net lines, drops a line with none left, and may list nothing", () => {
    expect(netLinesOf(placed())).toEqual([
      { orderItemRef: A, productRef: "p-1", variantRef: "v-1", quantity: 5 },
      { orderItemRef: B, productRef: "p-2", variantRef: null, quantity: 1 },
    ]);
    const some = placed().withRefundedUnits(
      units({ [A]: { unfulfilled: 2, fulfilled: 3 }, [B]: { unfulfilled: 1 } }),
    );
    expect(netLinesOf(some)).toEqual([
      { orderItemRef: A, productRef: "p-1", variantRef: "v-1", quantity: 3 },
    ]);
    const none = units({ [A]: { unfulfilled: 5 }, [B]: { unfulfilled: 1 } });
    expect(netLinesOf(placed().withRefundedUnits(none))).toEqual([]);
  });

  it("never goes below zero", () => {
    const [first] = placed().withRefundedUnits(units({ [A]: { unfulfilled: 9 } })).items;
    expect(first).toMatchObject({ netQuantity: 0, returnableQuantity: 0 });
  });

  it("replaces what an earlier read saw, so a voided refund gives the units back", () => {
    const refunded = placed().withRefundedUnits(units({ [A]: { unfulfilled: 2 } }));
    const later = refunded.withRefundedUnits(units({ [B]: { unfulfilled: 1 } }));
    expect(later.items.map((item) => item.netQuantity)).toEqual([5, 0]);
    expect(refunded.withRefundedUnits(new Map()).items.map((i) => i.netQuantity)).toEqual([5, 1]);
    const untouched = placed();
    expect(untouched.withRefundedUnits(new Map())).toBe(untouched);
  });
});

describe("refundedUnitsOf", () => {
  it("adds up open and paid requests per line and side, and ignores a void one", () => {
    const requests = [
      refundRequest(1, { state: "open", lines: [line(A, "unfulfilled", 1)] }),
      refundRequest(2, {
        state: "done",
        settledAt: new Date(0),
        lines: [line(A, "unfulfilled", 2), line(A, "fulfilled", 1), line(B, "fulfilled", 1)],
      }),
      refundRequest(3, {
        state: "void",
        settledAt: new Date(0),
        lines: [line(A, "unfulfilled", 9)],
      }),
    ];
    expect(refundedUnitsOf(requests)).toEqual(
      units({ [A]: { unfulfilled: 3, fulfilled: 1 }, [B]: { fulfilled: 1 } }),
    );
    expect(refundedUnitsOf([]).size).toBe(0);
  });
});

describe("a line's own discount", () => {
  it("survives the rebuild of the lines, with and without units for that line", () => {
    const base = placed();
    const [first, second] = base.items;
    if (first === undefined || second === undefined) throw new Error("setup");
    const order = Order.reconstitute(
      base.id,
      base.orderNumber,
      base.customerRef,
      base.currency,
      [
        OrderItem.create(first.id, first.snapshot, first.quantity, undefined, 500),
        OrderItem.create(second.id, second.snapshot, second.quantity, undefined, 0),
      ],
      base.shippingAddress,
      base.history,
      base.version,
    );
    const after = order.withRefundedUnits(units({ [A]: { unfulfilled: 1 } }));
    expect(after.items.map((item) => item.discountMinor)).toEqual([500, 0]);
    expect(after.items.map((item) => item.netQuantity)).toEqual([4, 1]);
    const cleared = after.withRefundedUnits(new Map());
    expect(cleared.items.map((item) => item.discountMinor)).toEqual([500, 0]);
  });
});
