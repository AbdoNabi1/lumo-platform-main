import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WiredAdmin } from "../composition";
import {
  countsAsToFulfil,
  factsOfOrder,
  fulfillmentFactsOf,
  fulfilmentSummaryOf,
  inUnfulfilledView,
  linesOfOrder,
  needsReview,
  orderLinesOf,
  type OrderLinesInput,
} from "./fulfillment-statuses-of";
import { fakeFulfilment, groupedFulfilments, groupedLines } from "./testing/fulfilment-fakes";

beforeEach(() => {
  expect.hasAssertions();
});

const principal = { id: "staff-1", kind: "staff", roles: ["admin"] } as never;

/** One order with one line of `quantity` units. */
const oneLine = (orderId: string, quantity: number): OrderLinesInput => ({
  orderId,
  lines: [{ orderItemRef: `${orderId}-line`, productRef: "p-1", variantRef: null, quantity }],
});

function adminAnswering(
  fulfilments: ReturnType<typeof groupedFulfilments> | { status: number; body: unknown },
) {
  const allFulfillmentsOfOrders = vi.fn().mockResolvedValue(fulfilments);
  return {
    admin: { orders: { allFulfillmentsOfOrders } } as unknown as Pick<WiredAdmin, "orders">,
    allFulfillmentsOfOrders,
  };
}

const one = (
  orderId: string,
  status: string,
  extra: { dispatchedAt?: Date; deliveredAt?: Date; trackingNumber?: string } = {},
) =>
  fakeFulfilment({
    id: `f-${status}`,
    orderRef: orderId,
    status,
    items: [{ productRef: "p-1", quantity: 1, orderItemRef: `${orderId}-line` }],
    ...extra,
  });

/**
 * The aggregate status of ONE fulfilment covering the whole 1-unit line, for each of Fulfillment's real
 * statuses — pinned through the real reader (`fulfillmentFactsOf`), so the table below is what the list,
 * detail, Unfulfilled tab, bulk Fulfill, Home and export all show. It replaces the newest-only table of
 * the old `deriveFulfillmentStatus`; the two behaviour changes are marked.
 */
describe("fulfillmentFactsOf — the status of one whole-line fulfilment, per lifecycle status", () => {
  it.each([
    ["created", "in_progress"],
    ["reservation_requested", "in_progress"],
    ["confirmed", "in_progress"],
    ["picking_started", "in_progress"],
    ["picking_completed", "in_progress"],
    ["packing_started", "in_progress"],
    ["packing_completed", "in_progress"],
    ["shipment_created", "in_progress"],
    ["tracking_assigned", "in_progress"],
    // CHANGED (Sol R1): a failed fulfilment keeps its allocation until the merchant cancels it.
    ["failed", "in_progress"],
    ["shipment_dispatched", "fulfilled"],
    ["in_transit", "fulfilled"],
    ["out_for_delivery", "fulfilled"],
    ["delivery_failed", "fulfilled"],
    ["returned", "fulfilled"],
    ["delivered", "delivered"],
    ["cancelled", "unfulfilled"],
  ] as const)("%s reads %s", async (status, expected) => {
    const { admin } = adminAnswering(groupedFulfilments([one("o1", status)]));

    const read = await fulfillmentFactsOf(admin, principal, "t-1", [oneLine("o1", 1)]);

    expect(read.ok && read.byOrder.get("o1")?.status).toBe(expected);
  });

  describe("closed does not keep its predecessor status, so it reads what the record shows", () => {
    it.each([
      // CHANGED (Sol R4): closed never counts as currently delivered, even with a delivery date.
      ["delivery date", { deliveredAt: new Date("2026-10-09") }, "fulfilled"],
      ["tracking number (legacy evidence)", { trackingNumber: "T-1" }, "fulfilled"],
      ["dispatch marker (manual hand-off, no tracking)", { dispatchedAt: new Date() }, "fulfilled"],
      ["nothing (cancelled then closed)", {}, "unfulfilled"],
    ] as const)("closed with %s reads %s", async (_name, extra, expected) => {
      const { admin } = adminAnswering(groupedFulfilments([one("o1", "closed", extra)]));

      const read = await fulfillmentFactsOf(admin, principal, "t-1", [oneLine("o1", 1)]);

      expect(read.ok && read.byOrder.get("o1")?.status).toBe(expected);
    });
  });

  it("a dispatch marker on a cancelled record wins but warns, and an anomalous order is never 'fulfilled'", async () => {
    const { admin } = adminAnswering(
      groupedFulfilments([one("o1", "cancelled", { dispatchedAt: new Date() })]),
    );

    const read = await fulfillmentFactsOf(admin, principal, "t-1", [oneLine("o1", 1)]);

    const facts = read.ok ? read.byOrder.get("o1") : undefined;
    expect(facts?.status).toBe("partially_fulfilled");
    expect(fulfilmentSummaryOf(facts as never).fulfillmentWarnings).toEqual([
      "DISPATCH_MARKER_ON_NONSHIPPED_STATUS",
    ]);
  });

  it("a status the table does not know reads in_progress with a warning, never shipped", async () => {
    const { admin } = adminAnswering(groupedFulfilments([one("o1", "some_future_status")]));

    const read = await fulfillmentFactsOf(admin, principal, "t-1", [oneLine("o1", 1)]);

    const facts = read.ok ? read.byOrder.get("o1") : undefined;
    expect(facts?.status).toBe("in_progress");
    expect(fulfilmentSummaryOf(facts as never).fulfillmentWarnings).toEqual([
      "UNKNOWN_FULFILMENT_STATUS",
    ]);
  });
});

describe("an order some of whose units were refunded before they shipped", () => {
  const order = (netQuantity: number) =>
    ({
      id: { toString: () => "o1" },
      items: [
        {
          id: { toString: () => "o1-line" },
          snapshot: { productId: "p-1" },
          quantity: 3,
          netQuantity,
        },
      ],
    }) as never;
  const factsOf = async (netQuantity: number, ...fulfilments: ReturnType<typeof one>[]) => {
    const { admin } = adminAnswering(groupedFulfilments(fulfilments));
    const read = await fulfillmentFactsOf(admin, principal, "t-1", [
      linesOfOrder(order(netQuantity)),
    ]);
    if (!read.ok) throw new Error("facts read failed");
    return factsOfOrder(read.byOrder, "o1");
  };

  it("is fulfilled once the units that are left have shipped", async () => {
    const facts = await factsOf(1, one("o1", "delivered"));
    expect(facts.status).toBe("delivered");
    expect(fulfilmentSummaryOf(facts)).toEqual({
      fulfilledUnits: 1,
      totalUnits: 1,
      fulfillmentWarnings: [],
    });
  });

  it("asks only for the units that are left", async () => {
    const facts = await factsOf(2, one("o1", "delivered"));
    expect(facts.quantities.totals.remainingToAllocate).toBe(1);
    expect(inUnfulfilledView(facts)).toBe(true);
  });

  it("leaves the to-fulfil lists when no unit is left", async () => {
    const facts = await factsOf(0);
    expect(facts.quantities.lines).toEqual([]);
    expect([inUnfulfilledView(facts), countsAsToFulfil(facts), needsReview(facts)]).toEqual([
      false,
      false,
      false,
    ]);
  });
});

describe("fulfillmentFactsOf — the reader every surface shares", () => {
  const f2Lines: OrderLinesInput = {
    orderId: "o1",
    lines: [
      { orderItemRef: "a1", productRef: "p-1", variantRef: "v1", quantity: 5 },
      { orderItemRef: "b1", productRef: "p-2", variantRef: null, quantity: 2 },
    ],
  };
  const firstShipped = fakeFulfilment({
    id: "f-1",
    orderRef: "o1",
    status: "shipment_dispatched",
    items: [{ productRef: "p-1", quantity: 2, orderItemRef: "a1", variantRef: "v1" }],
    dispatchedAt: new Date("2026-12-13T10:00:00.000Z"),
  });
  const secondPicking = fakeFulfilment({
    id: "f-2",
    orderRef: "o1",
    status: "picking_started",
    items: [
      { productRef: "p-1", quantity: 3, orderItemRef: "a1", variantRef: "v1" },
      { productRef: "p-2", quantity: 2, orderItemRef: "b1" },
    ],
  });

  it("folds EVERY fulfilment of the order (the older one is never lost): the F2 two-fulfilment fixture", async () => {
    const { admin, allFulfillmentsOfOrders } = adminAnswering(
      groupedFulfilments([firstShipped, secondPicking]),
    );

    const read = await fulfillmentFactsOf(admin, principal, "t-1", [f2Lines]);

    expect(allFulfillmentsOfOrders).toHaveBeenCalledTimes(1);
    expect(allFulfillmentsOfOrders).toHaveBeenCalledWith(principal, {
      tenantId: "t-1",
      orderIds: ["o1"],
    });
    const facts = read.ok ? factsOfOrder(read.byOrder, "o1") : undefined;
    expect(facts?.status).toBe("partially_fulfilled");
    expect(facts?.fulfilments.map((f) => f.id.toString())).toEqual(["f-1", "f-2"]);
    expect(fulfilmentSummaryOf(facts as never)).toEqual({
      fulfilledUnits: 2,
      totalUnits: 7,
      fulfillmentWarnings: [],
    });
    const [a, b] = facts?.quantities.lines ?? [];
    expect([a?.allocatedUnits, a?.shippedUnits, a?.remainingToAllocate]).toEqual([5, 2, 0]);
    expect([b?.allocatedUnits, b?.shippedUnits, b?.remainingToAllocate]).toEqual([2, 0, 0]);
    expect(inUnfulfilledView(facts as never)).toBe(false);
    expect(countsAsToFulfil(facts as never)).toBe(false);
    expect(needsReview(facts as never)).toBe(false);
  });

  it("every requested order has an entry: no fulfilments is 'unfulfilled' with everything remaining", async () => {
    const { admin } = adminAnswering(groupedFulfilments([]));

    const read = await fulfillmentFactsOf(admin, principal, "t-1", [oneLine("o1", 5)]);

    const facts = read.ok ? factsOfOrder(read.byOrder, "o1") : undefined;
    expect(facts?.status).toBe("unfulfilled");
    expect(facts?.quantities.totals.remainingToAllocate).toBe(5);
    expect(inUnfulfilledView(facts as never)).toBe(true);
    expect(countsAsToFulfil(facts as never)).toBe(true);
  });

  it("blocked legacy data is in the Unfulfilled view and needs review, but is not counted as to-fulfil", async () => {
    const legacy = fakeFulfilment({
      id: "f-legacy",
      orderRef: "o1",
      status: "shipment_dispatched",
      items: [{ productRef: "p-1", quantity: 2 }],
      dispatchedAt: new Date("2026-12-13T10:00:00.000Z"),
    });
    const { admin } = adminAnswering(groupedFulfilments([legacy]));
    const twoLinesOneProduct: OrderLinesInput = {
      orderId: "o1",
      lines: [
        { orderItemRef: "a1", productRef: "p-1", variantRef: null, quantity: 3 },
        { orderItemRef: "a2", productRef: "p-1", variantRef: null, quantity: 2 },
      ],
    };

    const read = await fulfillmentFactsOf(admin, principal, "t-1", [twoLinesOneProduct]);

    const facts = read.ok ? factsOfOrder(read.byOrder, "o1") : undefined;
    expect(inUnfulfilledView(facts as never)).toBe(true);
    expect(countsAsToFulfil(facts as never)).toBe(false);
    expect(needsReview(facts as never)).toBe(true);
    expect(fulfilmentSummaryOf(facts as never).fulfilledUnits).toBeNull();
  });

  it("no orders means no read", async () => {
    const { admin, allFulfillmentsOfOrders } = adminAnswering(groupedFulfilments([]));

    const read = await fulfillmentFactsOf(admin, principal, "t-1", []);

    expect(read).toEqual({ ok: true, byOrder: new Map() });
    expect(allFulfillmentsOfOrders).not.toHaveBeenCalled();
  });

  it("a non-200 read is returned as the response (never every order 'unfulfilled')", async () => {
    const { admin } = adminAnswering({ status: 403, body: { code: "FORBIDDEN" } });

    const read = await fulfillmentFactsOf(admin, principal, "t-1", [oneLine("o1", 1)]);

    expect(read).toEqual({ ok: false, response: { status: 403, body: { code: "FORBIDDEN" } } });
  });

  it("a thrown read and an unusable body are a 503 without the cause text", async () => {
    const thrown = {
      orders: { allFulfillmentsOfOrders: vi.fn().mockRejectedValue(new Error("secret db host")) },
    } as unknown as Pick<WiredAdmin, "orders">;
    const { admin: unusable } = adminAnswering({ status: 200, body: [] });

    const a = await fulfillmentFactsOf(thrown, principal, "t-1", [oneLine("o1", 1)]);
    const b = await fulfillmentFactsOf(unusable, principal, "t-1", [oneLine("o1", 1)]);

    for (const read of [a, b]) {
      expect(!read.ok && read.response.status).toBe(503);
      expect(JSON.stringify(!read.ok && read.response.body)).not.toContain("secret");
    }
  });

  it("factsOfOrder throws for an order the read never answered instead of defaulting to unfulfilled", () => {
    expect(() => factsOfOrder(new Map(), "o1")).toThrow(/missing for order o1/);
  });
});

describe("orderLinesOf — Home's batched lines of orders known only by id", () => {
  function adminLines(answer: unknown) {
    const orderLinesOfOrders = vi.fn().mockResolvedValue(answer);
    return {
      admin: { orders: { orderLinesOfOrders } } as unknown as Pick<WiredAdmin, "orders">,
      orderLinesOfOrders,
    };
  }

  it("answers one entry per requested id, from one read", async () => {
    const line = { orderItemRef: "a1", productRef: "p-1", variantRef: null, quantity: 5 };
    const { admin, orderLinesOfOrders } = adminLines(groupedLines({ o1: [line], o2: [line] }));

    const read = await orderLinesOf(admin, principal, "t-1", ["o1", "o2"]);

    expect(orderLinesOfOrders).toHaveBeenCalledTimes(1);
    expect(read).toEqual({
      ok: true,
      orders: [
        { orderId: "o1", lines: [line] },
        { orderId: "o2", lines: [line] },
      ],
    });
  });

  it("fails (503) when the read does not answer for an id, instead of dropping the order from the count", async () => {
    const { admin } = adminLines(groupedLines({}));

    const read = await orderLinesOf(admin, principal, "t-1", ["o1"]);

    expect(!read.ok && read.response.status).toBe(503);
  });

  it("returns a non-200 as the response, a thrown read as 503, and no ids without a read", async () => {
    const failed = adminLines({ status: 500, body: { message: "down" } });
    expect(await orderLinesOf(failed.admin, principal, "t-1", ["o1"])).toEqual({
      ok: false,
      response: { status: 500, body: { message: "down" } },
    });
    const thrown = {
      orders: { orderLinesOfOrders: vi.fn().mockRejectedValue(new Error("db down")) },
    } as unknown as Pick<WiredAdmin, "orders">;
    const read = await orderLinesOf(thrown, principal, "t-1", ["o1"]);
    expect(!read.ok && read.response.status).toBe(503);
    const none = adminLines(groupedLines({}));
    expect(await orderLinesOf(none.admin, principal, "t-1", [])).toEqual({ ok: true, orders: [] });
    expect(none.orderLinesOfOrders).not.toHaveBeenCalled();
  });
});
