import { describe, expect, it, vi } from "vitest";
import type { Order } from "@platform/orders";
import type { PaymentIntentSummary } from "@platform/payments";
import { logger } from "@platform/utils";
import { BULK_RUNNERS, codeOf } from "./order-bulk-actions";
import { fakeFulfilment, groupedFulfilments } from "./testing/fulfilment-fakes";

const principal = { id: "staff-1", kind: "staff", roles: ["admin"], tenantId: "t-1" } as never;

function order(id: string, events: readonly string[], paymentRef?: string): Order {
  return {
    id: { toString: () => id },
    history: events.map((type) => ({ type, occurredAt: new Date(0) })),
    paymentRef,
    items: [
      {
        id: { toString: () => `line-${id}` },
        snapshot: { productId: `p-${id}` },
        quantity: 2,
        netQuantity: 2,
      },
    ],
    totalAmount: () => ({ amountMinor: 45000 }),
  } as unknown as Order;
}

const page = (orders: readonly Order[]) => ({
  status: 200,
  body: { items: orders, pageInfo: { hasNextPage: false, endCursor: null } },
});

function cod(overrides: Partial<PaymentIntentSummary> = {}): PaymentIntentSummary {
  return {
    id: "i-1",
    orderRef: "o-1",
    provider: "cod",
    status: "created",
    amountMinor: 45000,
    currency: "EGP",
    settlesAtPayTime: true,
    settledByOperatorConfirmation: true,
    collectedOnDelivery: true,
    ...overrides,
  };
}

function stubAdmin(orders: readonly Order[]) {
  return {
    orders: {
      listOrders: vi.fn().mockResolvedValue(page(orders)),
      allFulfillmentsOfOrders: vi.fn().mockResolvedValue(groupedFulfilments([])),
      requestPaymentCapture: vi.fn().mockResolvedValue({ status: 200, body: {} }),
      paymentIntentsOf: vi.fn().mockResolvedValue({ status: 200, body: [] }),
      refundTotalsOf: vi.fn().mockResolvedValue({ status: 200, body: new Map<string, number>() }),
      archiveOrders: vi.fn(),
      unarchiveOrders: vi.fn(),
    },
    fulfillment: { create: vi.fn().mockResolvedValue({ status: 201, body: {} }) },
    partialFulfillmentEnabled: true,
    payments: { confirmCodCollection: vi.fn().mockResolvedValue({ status: 200, body: {} }) },
  };
}

const run = (
  action: keyof typeof BULK_RUNNERS,
  admin: ReturnType<typeof stubAdmin>,
  orderIds: readonly string[],
) => BULK_RUNNERS[action]({ admin: admin as never, principal, tenantId: "t-1", orderIds });

/** An open order with ONE line of `quantity` units: line `line-<id>`, product `p-<id>`. */
function orderOf(id: string, quantity: number, events: readonly string[] = ["placed"]): Order {
  return {
    ...order(id, events),
    items: [
      {
        id: { toString: () => `line-${id}` },
        snapshot: { productId: `p-${id}` },
        quantity,
        netQuantity: quantity,
      },
    ],
  } as unknown as Order;
}

/** One stored fulfilment of `orderId`'s only line. */
const stored = (
  fulfilmentId: string,
  orderId: string,
  status: string,
  quantity: number,
  extra: { readonly dispatchedAt?: Date } = {},
) =>
  fakeFulfilment({
    id: fulfilmentId,
    orderRef: orderId,
    status,
    items: [{ productRef: `p-${orderId}`, quantity, orderItemRef: `line-${orderId}` }],
    ...extra,
  });

const SHIPPED = { dispatchedAt: new Date("2026-12-13T10:00:00.000Z") };

describe("bulk fulfill (Fulfill items) — wave 3b-1b-2: only what is still left to allocate", () => {
  it("opens a fulfillment for the remaining items of each eligible order, and skips or fails the rest", async () => {
    const admin = stubAdmin([
      order("o-1", ["placed"]),
      order("o-2", ["placed"]),
      order("o-3", ["placed", "cancelled"]),
      order("o-5", ["placed"]),
      order("o-6", ["placed"]),
      order("o-7", ["placed"]),
    ]);
    // o-2: everything (2 units) is already allocated to a fulfilment being prepared.
    admin.orders.allFulfillmentsOfOrders.mockResolvedValue(
      groupedFulfilments([stored("f-2", "o-2", "picking_started", 2)]),
    );
    admin.fulfillment.create.mockImplementation(
      async (_p: unknown, input: { orderRef: string }) => {
        if (input.orderRef === "o-5") return { status: 409, body: { message: "Out of stock" } };
        if (input.orderRef === "o-6") throw new Error("boom");
        if (input.orderRef === "o-7") {
          return {
            status: 409,
            body: { code: "OVER_FULFILLMENT", message: "OVER_FULFILLMENT: too many" },
          };
        }
        return { status: 201, body: {} };
      },
    );

    const outcome = await run("fulfill", admin, ["o-1", "o-2", "o-3", "o-4", "o-5", "o-6", "o-7"]);

    expect(outcome).toEqual({
      ok: true,
      results: [
        { orderId: "o-1", outcome: "ok" },
        { orderId: "o-2", outcome: "skipped", reason: "nothing_remaining" },
        { orderId: "o-3", outcome: "skipped", reason: "order_not_open" },
        { orderId: "o-4", outcome: "failed", reason: "not_found" },
        { orderId: "o-5", outcome: "failed", reason: "Out of stock" },
        { orderId: "o-6", outcome: "failed", reason: "unexpected_error" },
        { orderId: "o-7", outcome: "failed", reason: "OVER_FULFILLMENT" },
      ],
    });
    expect(admin.orders.listOrders).toHaveBeenCalledTimes(1);
    expect(admin.orders.listOrders).toHaveBeenCalledWith(principal, {
      tenantId: "t-1",
      ids: ["o-1", "o-2", "o-3", "o-4", "o-5", "o-6", "o-7"],
      first: 7,
    });
    // ONE batched read of every fulfilment of the loaded orders, never one per order.
    expect(admin.orders.allFulfillmentsOfOrders).toHaveBeenCalledTimes(1);
    expect(admin.fulfillment.create).toHaveBeenCalledWith(principal, {
      tenantId: "t-1",
      orderRef: "o-1",
      items: [{ productRef: "p-o-1", quantity: 2, orderItemRef: "line-o-1" }],
    });
  });

  it("2 shipped of 5 creates exactly the remaining 3, through the same create call", async () => {
    const admin = stubAdmin([orderOf("o-1", 5)]);
    admin.orders.allFulfillmentsOfOrders.mockResolvedValue(
      groupedFulfilments([stored("f-1", "o-1", "shipment_dispatched", 2, SHIPPED)]),
    );

    const outcome = await run("fulfill", admin, ["o-1"]);

    expect(outcome.ok && outcome.results).toEqual([{ orderId: "o-1", outcome: "ok" }]);
    expect(admin.fulfillment.create).toHaveBeenCalledTimes(1);
    expect(admin.fulfillment.create).toHaveBeenCalledWith(principal, {
      tenantId: "t-1",
      orderRef: "o-1",
      items: [{ productRef: "p-o-1", quantity: 3, orderItemRef: "line-o-1" }],
    });
  });

  it("2 allocated (not shipped) of 5 creates exactly the remaining 3", async () => {
    const admin = stubAdmin([orderOf("o-1", 5)]);
    admin.orders.allFulfillmentsOfOrders.mockResolvedValue(
      groupedFulfilments([stored("f-1", "o-1", "picking_started", 2)]),
    );

    await run("fulfill", admin, ["o-1"]);

    expect(admin.fulfillment.create).toHaveBeenCalledWith(principal, {
      tenantId: "t-1",
      orderRef: "o-1",
      items: [{ productRef: "p-o-1", quantity: 3, orderItemRef: "line-o-1" }],
    });
  });

  it("5 allocated (not shipped) of 5 creates nothing: it is skipped as nothing_remaining", async () => {
    const admin = stubAdmin([orderOf("o-1", 5)]);
    admin.orders.allFulfillmentsOfOrders.mockResolvedValue(
      groupedFulfilments([
        stored("f-1", "o-1", "picking_started", 2),
        stored("f-2", "o-1", "created", 3),
      ]),
    );

    const outcome = await run("fulfill", admin, ["o-1"]);

    expect(outcome.ok && outcome.results).toEqual([
      { orderId: "o-1", outcome: "skipped", reason: "nothing_remaining" },
    ]);
    expect(admin.fulfillment.create).not.toHaveBeenCalled();
  });

  it("a failed (reservation) fulfilment keeps its allocation: nothing is created over it", async () => {
    const admin = stubAdmin([orderOf("o-1", 5)]);
    admin.orders.allFulfillmentsOfOrders.mockResolvedValue(
      groupedFulfilments([stored("f-1", "o-1", "failed", 5)]),
    );

    const outcome = await run("fulfill", admin, ["o-1"]);

    expect(outcome.ok && outcome.results).toEqual([
      { orderId: "o-1", outcome: "skipped", reason: "nothing_remaining" },
    ]);
    expect(admin.fulfillment.create).not.toHaveBeenCalled();
  });

  it("a stale positive remaining that loses the race is an explicit failure with the code, never a success or a whole-order retry", async () => {
    const admin = stubAdmin([orderOf("o-1", 5)]);
    admin.orders.allFulfillmentsOfOrders.mockResolvedValue(
      groupedFulfilments([stored("f-1", "o-1", "shipment_dispatched", 2, SHIPPED)]),
    );
    admin.fulfillment.create.mockResolvedValue({
      status: 409,
      body: { code: "OVER_FULFILLMENT", message: "OVER_FULFILLMENT: the quantities exceed" },
    });

    const outcome = await run("fulfill", admin, ["o-1"]);

    expect(outcome.ok && outcome.results).toEqual([
      { orderId: "o-1", outcome: "failed", reason: "OVER_FULFILLMENT" },
    ]);
    expect(admin.fulfillment.create).toHaveBeenCalledTimes(1);
  });

  it("codeOf reads only the fulfilment refusal codes of a 409; every other answer keeps its message", () => {
    expect(codeOf({ status: 409, body: { code: "OVER_FULFILLMENT" } })).toBe("OVER_FULFILLMENT");
    expect(codeOf({ status: 409, body: { code: "ORDER_NOT_OPEN" } })).toBe("ORDER_NOT_OPEN");
    expect(codeOf({ status: 409, body: { code: "CARRIER_MANAGED" } })).toBeUndefined();
    expect(codeOf({ status: 422, body: { code: "OVER_FULFILLMENT" } })).toBeUndefined();
    expect(codeOf({ status: 409, body: null })).toBeUndefined();
  });

  it("legacy data that cannot be matched to a line is skipped as fulfillment_unresolved, never guessed", async () => {
    const admin = stubAdmin([orderOf("o-1", 5)]);
    // A ref-less consuming legacy item of the product, on an order with TWO lines of that product.
    const twoLines = {
      ...orderOf("o-1", 5),
      items: [
        {
          id: { toString: () => "line-a" },
          snapshot: { productId: "p-1" },
          quantity: 3,
          netQuantity: 3,
        },
        {
          id: { toString: () => "line-b" },
          snapshot: { productId: "p-1" },
          quantity: 2,
          netQuantity: 2,
        },
      ],
    } as unknown as Order;
    admin.orders.listOrders.mockResolvedValue(page([twoLines]));
    admin.orders.allFulfillmentsOfOrders.mockResolvedValue(
      groupedFulfilments([
        fakeFulfilment({
          id: "f-legacy",
          orderRef: "o-1",
          status: "shipment_dispatched",
          items: [{ productRef: "p-1", quantity: 2 }],
          ...SHIPPED,
        }),
      ]),
    );

    const outcome = await run("fulfill", admin, ["o-1"]);

    expect(outcome.ok && outcome.results).toEqual([
      { orderId: "o-1", outcome: "skipped", reason: "fulfillment_unresolved" },
    ]);
    expect(admin.fulfillment.create).not.toHaveBeenCalled();
  });

  it("while partial fulfilment is not enabled, an order that already has a fulfilment is skipped as partial_fulfillment_disabled", async () => {
    const admin = stubAdmin([orderOf("o-1", 5), orderOf("o-2", 5)]);
    admin.partialFulfillmentEnabled = false;
    admin.orders.allFulfillmentsOfOrders.mockResolvedValue(
      groupedFulfilments([stored("f-1", "o-1", "shipment_dispatched", 2, SHIPPED)]),
    );

    const outcome = await run("fulfill", admin, ["o-1", "o-2"]);

    expect(outcome.ok && outcome.results).toEqual([
      { orderId: "o-1", outcome: "skipped", reason: "partial_fulfillment_disabled" },
      { orderId: "o-2", outcome: "ok" },
    ]);
    expect(admin.fulfillment.create).toHaveBeenCalledTimes(1);
  });

  it("carries each line's id and, when the line has one, its variant onto the fulfilment items", async () => {
    const withVariant = {
      ...order("o-1", ["placed", "paid"]),
      items: [
        {
          id: { toString: () => "line-a" },
          snapshot: { productId: "p-1", variantRef: "variant-red" },
          quantity: 1,
          netQuantity: 1,
        },
        {
          id: { toString: () => "line-b" },
          snapshot: { productId: "p-2" },
          quantity: 3,
          netQuantity: 3,
        },
      ],
    } as unknown as Order;
    const admin = stubAdmin([withVariant]);

    await run("fulfill", admin, ["o-1"]);

    expect(admin.fulfillment.create).toHaveBeenCalledWith(principal, {
      tenantId: "t-1",
      orderRef: "o-1",
      items: [
        { productRef: "p-1", quantity: 1, orderItemRef: "line-a", variantRef: "variant-red" },
        { productRef: "p-2", quantity: 3, orderItemRef: "line-b" },
      ],
    });
  });

  it("skips a refunded order (legacy placed → paid → refunded), like the order page", async () => {
    const admin = stubAdmin([order("o-1", ["placed", "paid", "refunded"])]);

    const outcome = await run("fulfill", admin, ["o-1"]);

    expect(outcome.ok && outcome.results).toEqual([
      { orderId: "o-1", outcome: "skipped", reason: "payment_refunded" },
    ]);
    expect(admin.fulfillment.create).not.toHaveBeenCalled();
  });

  it("answers a failed list read as the response, touching nothing", async () => {
    const admin = stubAdmin([]);
    admin.orders.listOrders.mockResolvedValue({ status: 500, body: {} });
    expect(await run("fulfill", admin, ["o-1"])).toEqual({
      ok: false,
      response: { status: 500, body: {} },
    });
    expect(admin.fulfillment.create).not.toHaveBeenCalled();
  });

  it("a failed fulfilment-facts read fails the whole action before any order is touched (never 'unfulfilled')", async () => {
    const admin = stubAdmin([orderOf("o-1", 5)]);
    admin.orders.allFulfillmentsOfOrders.mockResolvedValue({ status: 500, body: { message: "x" } });

    expect(await run("fulfill", admin, ["o-1"])).toEqual({
      ok: false,
      response: { status: 500, body: { message: "x" } },
    });

    admin.orders.allFulfillmentsOfOrders.mockRejectedValue(new Error("db down"));
    const thrown = await run("fulfill", admin, ["o-1"]);
    expect(!thrown.ok && thrown.response.status).toBe(503);
    expect(admin.fulfillment.create).not.toHaveBeenCalled();
  });
});

describe("a throw while running one order", () => {
  it("is logged with the action and order (no bodies), fails that order and still runs the others", async () => {
    const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    try {
      const admin = stubAdmin([order("o-1", ["placed"]), order("o-2", ["placed"])]);
      admin.orders.requestPaymentCapture.mockImplementation(
        async (_p: unknown, input: { orderId: string }) => {
          if (input.orderId === "o-1") throw new Error("db down");
          return { status: 200, body: {} };
        },
      );

      const outcome = await run("capture_payments", admin, ["o-1", "o-2"]);

      expect(outcome.ok && outcome.results).toEqual([
        { orderId: "o-1", outcome: "failed", reason: "unexpected_error" },
        { orderId: "o-2", outcome: "ok" },
      ]);
      expect(errorLog).toHaveBeenCalledTimes(1);
      expect(errorLog).toHaveBeenCalledWith(expect.any(String), {
        action: "capture_payments",
        orderId: "o-1",
        tenantId: "t-1",
        error: "db down",
      });
    } finally {
      errorLog.mockRestore();
    }
  });
});

describe("bulk capture_payments (Capture payments)", () => {
  it("requests payment only for open, pending orders with no linked payment", async () => {
    const admin = stubAdmin([
      order("o-1", ["placed"]),
      order("o-2", ["placed", "paid"]),
      order("o-3", ["created", "confirmed", "awaiting_payment", "payment_requested"], "i-3"),
      order("o-4", ["placed", "cancelled"]),
    ]);

    const outcome = await run("capture_payments", admin, ["o-1", "o-2", "o-3", "o-4"]);

    expect(outcome.ok && outcome.results).toEqual([
      { orderId: "o-1", outcome: "ok" },
      { orderId: "o-2", outcome: "skipped", reason: "payment_not_pending" },
      { orderId: "o-3", outcome: "skipped", reason: "payment_already_requested" },
      { orderId: "o-4", outcome: "skipped", reason: "order_not_open" },
    ]);
    expect(admin.orders.requestPaymentCapture).toHaveBeenCalledTimes(1);
    expect(admin.orders.requestPaymentCapture).toHaveBeenCalledWith(principal, {
      tenantId: "t-1",
      orderId: "o-1",
    });
  });
});

describe("bulk mark_cod_collected (Mark cash as received)", () => {
  const PENDING_COD = ["created", "confirmed", "awaiting_payment", "payment_requested"];

  it("settles each pending cash-on-delivery payment for the amount read from the intent", async () => {
    const admin = stubAdmin([
      order("o-1", PENDING_COD, "i-1"),
      order("o-2", PENDING_COD, "i-2"),
      order("o-3", PENDING_COD, "i-3"),
      order("o-4", PENDING_COD, "i-4"),
      order("o-5", ["placed", "paid"], "i-5"),
    ]);
    admin.orders.paymentIntentsOf.mockResolvedValue({
      status: 200,
      body: [
        cod(),
        cod({
          id: "i-2",
          orderRef: "o-2",
          provider: "stripe",
          settlesAtPayTime: false,
          settledByOperatorConfirmation: false,
          collectedOnDelivery: false,
        }),
        cod({ id: "i-3", orderRef: "o-3", status: "captured" }),
        cod({ id: "i-4", orderRef: "someone-else" }),
        cod({ id: "i-5", orderRef: "o-5" }),
      ],
    });

    const outcome = await run("mark_cod_collected", admin, ["o-1", "o-2", "o-3", "o-4", "o-5"]);

    expect(outcome.ok && outcome.results).toEqual([
      { orderId: "o-1", outcome: "ok" },
      { orderId: "o-2", outcome: "skipped", reason: "not_cash_on_delivery" },
      { orderId: "o-3", outcome: "skipped", reason: "not_cash_on_delivery" },
      { orderId: "o-4", outcome: "skipped", reason: "not_cash_on_delivery" },
      { orderId: "o-5", outcome: "skipped", reason: "payment_not_pending" },
    ]);
    expect(admin.orders.paymentIntentsOf).toHaveBeenCalledTimes(1);
    expect(admin.payments.confirmCodCollection).toHaveBeenCalledTimes(1);
    expect(admin.payments.confirmCodCollection).toHaveBeenCalledWith(principal, {
      tenantId: "t-1",
      paymentIntentId: "i-1",
      collectedAmountMinor: 45000,
      currency: "EGP",
    });
  });

  it("never marks a draft completed as paid (manual) as cash received, even while its intent is pending (Ruling 9)", async () => {
    const admin = stubAdmin([order("o-1", PENDING_COD, "i-1")]);
    admin.orders.paymentIntentsOf.mockResolvedValue({
      status: 200,
      body: [cod({ provider: "manual", collectedOnDelivery: false })],
    });

    const outcome = await run("mark_cod_collected", admin, ["o-1"]);

    expect(outcome.ok && outcome.results).toEqual([
      { orderId: "o-1", outcome: "skipped", reason: "not_cash_on_delivery" },
    ]);
    expect(admin.payments.confirmCodCollection).not.toHaveBeenCalled();
  });

  it("skips a cancelled order whose cash-on-delivery payment is still pending, confirming nothing", async () => {
    const admin = stubAdmin([order("o-1", [...PENDING_COD, "cancelled"], "i-1")]);
    admin.orders.paymentIntentsOf.mockResolvedValue({ status: 200, body: [cod()] });

    const outcome = await run("mark_cod_collected", admin, ["o-1"]);

    expect(outcome.ok && outcome.results).toEqual([
      { orderId: "o-1", outcome: "skipped", reason: "payment_not_pending" },
    ]);
    expect(admin.payments.confirmCodCollection).not.toHaveBeenCalled();
  });

  it("skips a pending order whose intent is already settled, or cancelled", async () => {
    const admin = stubAdmin([
      order("o-1", PENDING_COD, "i-1"),
      order("o-2", PENDING_COD, "i-2"),
      order("o-3", PENDING_COD, "i-3"),
    ]);
    admin.orders.paymentIntentsOf.mockResolvedValue({
      status: 200,
      body: [
        cod({ status: "refunded" }),
        cod({ id: "i-2", orderRef: "o-2", status: "cancelled" }),
        cod({ id: "i-3", orderRef: "o-3", status: "partially_refunded" }),
      ],
    });

    const outcome = await run("mark_cod_collected", admin, ["o-1", "o-2", "o-3"]);

    expect(outcome.ok && outcome.results).toEqual([
      { orderId: "o-1", outcome: "skipped", reason: "not_cash_on_delivery" },
      { orderId: "o-2", outcome: "skipped", reason: "not_cash_on_delivery" },
      { orderId: "o-3", outcome: "skipped", reason: "not_cash_on_delivery" },
    ]);
    expect(admin.payments.confirmCodCollection).not.toHaveBeenCalled();
  });

  it("settles nothing when the payments read fails", async () => {
    const admin = stubAdmin([order("o-1", PENDING_COD, "i-1")]);
    admin.orders.paymentIntentsOf.mockResolvedValue({ status: 503, body: {} });
    expect((await run("mark_cod_collected", admin, ["o-1"])).ok).toBe(false);
    expect(admin.payments.confirmCodCollection).not.toHaveBeenCalled();
  });
});

describe("bulk archive / unarchive", () => {
  it("maps the use case's outcomes and passes the actor", async () => {
    const admin = stubAdmin([]);
    admin.orders.archiveOrders.mockResolvedValue({
      status: 200,
      body: {
        results: [
          { orderId: "o-1", outcome: "changed", archivedAt: new Date(0) },
          { orderId: "o-2", outcome: "unchanged", archivedAt: new Date(0) },
          { orderId: "o-3", outcome: "not_found", archivedAt: null },
        ],
      },
    });
    admin.orders.unarchiveOrders.mockResolvedValue({
      status: 200,
      body: { results: [{ orderId: "o-1", outcome: "unchanged", archivedAt: null }] },
    });

    const archived = await run("archive", admin, ["o-1", "o-2", "o-3"]);
    const unarchived = await run("unarchive", admin, ["o-1"]);

    expect(archived.ok && archived.results).toEqual([
      { orderId: "o-1", outcome: "ok" },
      { orderId: "o-2", outcome: "skipped", reason: "already_archived" },
      { orderId: "o-3", outcome: "failed", reason: "not_found" },
    ]);
    expect(unarchived.ok && unarchived.results).toEqual([
      { orderId: "o-1", outcome: "skipped", reason: "not_archived" },
    ]);
    expect(admin.orders.archiveOrders).toHaveBeenCalledWith(principal, {
      tenantId: "t-1",
      orderIds: ["o-1", "o-2", "o-3"],
      actorRef: "staff-1",
    });
  });
});

describe("bulk add_tags / remove_tags (order operations Part 2)", () => {
  const results = (rows: readonly [string, string][]) => ({
    status: 200,
    body: {
      results: rows.map(([orderId, outcome]) => ({ orderId, outcome, tags: [], changedTags: [] })),
    },
  });

  function tagAdmin() {
    const base = stubAdmin([]);
    return {
      ...base,
      orders: {
        ...base.orders,
        addOrderTags: vi.fn().mockResolvedValue(
          results([
            ["o-1", "changed"],
            ["o-2", "unchanged"],
            ["o-3", "too_many_tags"],
            ["o-4", "not_found"],
          ]),
        ),
        removeOrderTags: vi.fn().mockResolvedValue(results([["o-1", "unchanged"]])),
      },
    };
  }

  it("passes the tags in one call and maps each order's outcome", async () => {
    const admin = tagAdmin();
    const added = await BULK_RUNNERS.add_tags({
      admin: admin as never,
      principal,
      tenantId: "t-1",
      orderIds: ["o-1", "o-2", "o-3", "o-4"],
      tags: ["VIP"],
    });
    // perOrderOutcomes: a bulk call never answers a whole-request 422 for one order past the cap.
    expect(admin.orders.addOrderTags).toHaveBeenCalledWith(principal, {
      tenantId: "t-1",
      orderIds: ["o-1", "o-2", "o-3", "o-4"],
      tags: ["VIP"],
      perOrderOutcomes: true,
    });
    expect(added).toEqual({
      ok: true,
      results: [
        { orderId: "o-1", outcome: "ok" },
        { orderId: "o-2", outcome: "skipped", reason: "already_tagged" },
        { orderId: "o-3", outcome: "failed", reason: "too_many_tags" },
        { orderId: "o-4", outcome: "failed", reason: "not_found" },
      ],
    });
    const removed = await BULK_RUNNERS.remove_tags({
      admin: admin as never,
      principal,
      tenantId: "t-1",
      orderIds: ["o-1"],
      tags: ["VIP"],
    });
    expect(removed).toEqual({
      ok: true,
      results: [{ orderId: "o-1", outcome: "skipped", reason: "not_tagged" }],
    });
  });

  it("answers the use case's refusal (a tag over 40 characters) as the response", async () => {
    const admin = tagAdmin();
    admin.orders.addOrderTags.mockResolvedValue({ status: 422, body: { message: "too long" } });
    const outcome = await BULK_RUNNERS.add_tags({
      admin: admin as never,
      principal,
      tenantId: "t-1",
      orderIds: ["o-1"],
      tags: ["x".repeat(41)],
    });
    expect(outcome).toEqual({
      ok: false,
      response: { status: 422, body: { message: "too long" } },
    });
  });
});

describe("recorded refunds in bulk actions (wave 3b-1a R3 + R4)", () => {
  const totals = (entries: readonly (readonly [string, number])[]) => ({
    status: 200,
    body: new Map(entries),
  });

  it("reads the refund sums ONCE per selected set, with the tenant", async () => {
    const admin = stubAdmin([order("o-1", ["placed"]), order("o-2", ["placed"])]);
    await run("capture_payments", admin, ["o-1", "o-2"]);
    expect(admin.orders.refundTotalsOf).toHaveBeenCalledTimes(1);
    expect(admin.orders.refundTotalsOf).toHaveBeenCalledWith(principal, {
      tenantId: "t-1",
      orderIds: ["o-1", "o-2"],
    });
  });

  it("fulfill skips a fully refunded order (records cover the total) but not a partially refunded one", async () => {
    const admin = stubAdmin([order("o-1", ["placed", "paid"]), order("o-2", ["placed", "paid"])]);
    admin.orders.refundTotalsOf.mockResolvedValue(
      totals([
        ["o-1", 45000],
        ["o-2", 2500],
      ]),
    );
    const outcome = await run("fulfill", admin, ["o-1", "o-2"]);
    expect(outcome.ok && outcome.results).toEqual([
      { orderId: "o-1", outcome: "skipped", reason: "payment_refunded" },
      { orderId: "o-2", outcome: "ok" },
    ]);
    expect(admin.fulfillment.create).toHaveBeenCalledTimes(1);
  });

  it("capture and mark-cash skip both a partially and a fully refunded created-only order, with no money call", async () => {
    const events = ["created", "payment_requested"];
    for (const action of ["capture_payments", "mark_cod_collected"] as const) {
      const admin = stubAdmin([order("o-1", events, "i-1"), order("o-2", events, "i-2")]);
      admin.orders.refundTotalsOf.mockResolvedValue(
        totals([
          ["o-1", 10000],
          ["o-2", 45000],
        ]),
      );
      admin.orders.paymentIntentsOf.mockResolvedValue({
        status: 200,
        body: [cod({ id: "i-1", orderRef: "o-1" }), cod({ id: "i-2", orderRef: "o-2" })],
      });
      const outcome = await run(action, admin, ["o-1", "o-2"]);
      expect(outcome.ok && outcome.results, action).toEqual([
        { orderId: "o-1", outcome: "skipped", reason: "payment_not_pending" },
        { orderId: "o-2", outcome: "skipped", reason: "payment_not_pending" },
      ]);
      expect(admin.orders.requestPaymentCapture).not.toHaveBeenCalled();
      expect(admin.payments.confirmCodCollection).not.toHaveBeenCalled();
    }
  });

  it("an order with no recorded refund is unchanged: still pending, still markable", async () => {
    const admin = stubAdmin([order("o-1", ["created", "payment_requested"], "i-1")]);
    admin.orders.paymentIntentsOf.mockResolvedValue({
      status: 200,
      body: [cod({ id: "i-1", orderRef: "o-1" })],
    });
    const outcome = await run("mark_cod_collected", admin, ["o-1"]);
    expect(outcome.ok && outcome.results).toEqual([{ orderId: "o-1", outcome: "ok" }]);
    expect(admin.payments.confirmCodCollection).toHaveBeenCalledTimes(1);
  });

  it.each(["fulfill", "capture_payments", "mark_cod_collected"] as const)(
    "%s refuses with a generic 503 before any side effect when the sums reject",
    async (action) => {
      const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);
      try {
        const admin = stubAdmin([order("o-1", ["created"], "i-1")]);
        admin.orders.refundTotalsOf.mockRejectedValue(new Error("db password leaked"));
        const outcome = await run(action, admin, ["o-1"]);
        expect(outcome.ok).toBe(false);
        expect(!outcome.ok && outcome.response.status).toBe(503);
        expect(JSON.stringify(!outcome.ok && outcome.response.body)).not.toContain("leaked");
        expect(admin.fulfillment.create).not.toHaveBeenCalled();
        expect(admin.orders.requestPaymentCapture).not.toHaveBeenCalled();
        expect(admin.payments.confirmCodCollection).not.toHaveBeenCalled();
      } finally {
        errorLog.mockRestore();
      }
    },
  );

  it.each(["fulfill", "capture_payments", "mark_cod_collected"] as const)(
    "%s refuses with a generic 503 before any side effect when the sums answer non-200",
    async (action) => {
      const admin = stubAdmin([order("o-1", ["created"], "i-1")]);
      admin.orders.refundTotalsOf.mockResolvedValue({ status: 500, body: { message: "boom" } });
      const outcome = await run(action, admin, ["o-1"]);
      expect(!outcome.ok && outcome.response.status).toBe(503);
      expect(admin.fulfillment.create).not.toHaveBeenCalled();
      expect(admin.orders.requestPaymentCapture).not.toHaveBeenCalled();
      expect(admin.payments.confirmCodCollection).not.toHaveBeenCalled();
    },
  );
});
