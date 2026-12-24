import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FormState } from "@/lib/api/mutation";
import { en } from "@/messages/en";

const payments = vi.hoisted(() => ({
  fetchPaymentIntent: vi.fn(),
  confirmCodCollection: vi.fn(),
}));
const orders = vi.hoisted(() => ({
  refundOrder: vi.fn(),
  bulkOrders: vi.fn(),
  archiveOrder: vi.fn(),
  unarchiveOrder: vi.fn(),
  fetchOrdersPage: vi.fn(),
}));
const revalidatePath = vi.hoisted(() => vi.fn());
const readSession = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/session", () => ({ readSession }));

vi.mock("@/lib/api/payments", () => ({
  fetchPaymentIntent: payments.fetchPaymentIntent,
  confirmCodCollection: payments.confirmCodCollection,
}));
vi.mock("@/lib/api/orders", () => ({
  advanceOrder: vi.fn(),
  createOrderFromCheckout: vi.fn(),
  markOrderPaid: vi.fn(),
  refundOrder: orders.refundOrder,
  requestFulfillment: vi.fn(),
  requestPaymentCapture: vi.fn(),
  bulkOrders: orders.bulkOrders,
  archiveOrder: orders.archiveOrder,
  unarchiveOrder: orders.unarchiveOrder,
  fetchOrdersPage: orders.fetchOrdersPage,
  BULK_ORDER_ACTIONS: [
    "archive",
    "unarchive",
    "fulfill",
    "capture_payments",
    "mark_cod_collected",
    "add_tags",
    "remove_tags",
  ],
}));
vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => undefined }),
}));

const {
  archiveOrderAction,
  confirmCodCollectionAction,
  refundOrderAction,
  runBulkOrderAction,
  unarchiveOrderAction,
} = await import("./actions");

const idle: FormState = { status: "idle" };

function form(fields: Record<string, string>): FormData {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) formData.append(key, value);
  return formData;
}

function intent(overrides: Record<string, unknown> = {}) {
  return {
    id: "intent-1",
    orderRef: "order-1",
    provider: "cod",
    status: "created",
    currency: "EGP",
    amountMinor: 45000,
    authorizedAmountMinor: null,
    capturedAmountMinor: 0,
    refundedAmountMinor: 0,
    pspReference: null,
    capturedAt: null,
    refundedAt: null,
    ...overrides,
  };
}

beforeEach(() => {
  payments.fetchPaymentIntent
    .mockReset()
    .mockResolvedValue({ outcome: "ok", paymentIntent: intent() });
  payments.confirmCodCollection.mockReset().mockResolvedValue({ outcome: "ok", data: {} });
  revalidatePath.mockReset();
});

describe("confirmCodCollectionAction (Plan 3A)", () => {
  it("collects the amount and currency read from the payment intent on the server, never from the form", async () => {
    const state = await confirmCodCollectionAction(
      idle,
      form({
        orderId: "order-1",
        paymentIntentId: "intent-1",
        // A tampered browser tries to settle for less, or in another currency.
        collectedAmountMinor: "1",
        currency: "USD",
      }),
    );

    expect(state).toEqual({ status: "success" });
    expect(payments.confirmCodCollection).toHaveBeenCalledTimes(1);
    expect(payments.confirmCodCollection).toHaveBeenCalledWith(
      "intent-1",
      45000,
      "EGP",
      expect.any(String),
    );
  });

  it("refreshes the order page and the orders list on success", async () => {
    await confirmCodCollectionAction(
      idle,
      form({ orderId: "order-1", paymentIntentId: "intent-1" }),
    );

    expect(revalidatePath).toHaveBeenCalledWith("/orders/order-1");
    expect(revalidatePath).toHaveBeenCalledWith("/orders");
  });

  it("refuses without any API call when an id is missing", async () => {
    const state = await confirmCodCollectionAction(idle, form({ orderId: "order-1" }));

    expect(state.status).toBe("error");
    expect(payments.fetchPaymentIntent).not.toHaveBeenCalled();
    expect(payments.confirmCodCollection).not.toHaveBeenCalled();
  });

  it("refuses a payment that is not cash on delivery", async () => {
    payments.fetchPaymentIntent.mockResolvedValue({
      outcome: "ok",
      paymentIntent: intent({ provider: "stripe" }),
    });

    const state = await confirmCodCollectionAction(
      idle,
      form({ orderId: "order-1", paymentIntentId: "intent-1" }),
    );

    expect(state.status).toBe("error");
    expect(payments.confirmCodCollection).not.toHaveBeenCalled();
  });

  it("settles a pending staff-recorded (manual) payment of this order — a draft's Mark as paid that stopped half-way", async () => {
    payments.fetchPaymentIntent.mockResolvedValue({
      outcome: "ok",
      paymentIntent: intent({ provider: "manual" }),
    });

    const state = await confirmCodCollectionAction(
      idle,
      form({ orderId: "order-1", paymentIntentId: "intent-1" }),
    );

    expect(state).toEqual({ status: "success" });
    expect(payments.confirmCodCollection).toHaveBeenCalledWith(
      "intent-1",
      45000,
      "EGP",
      expect.any(String),
    );
  });

  it("still refuses a manual payment of another order", async () => {
    payments.fetchPaymentIntent.mockResolvedValue({
      outcome: "ok",
      paymentIntent: intent({ provider: "manual", orderRef: "order-2" }),
    });

    const state = await confirmCodCollectionAction(
      idle,
      form({ orderId: "order-1", paymentIntentId: "intent-1" }),
    );

    expect(state.status).toBe("error");
    expect(payments.confirmCodCollection).not.toHaveBeenCalled();
  });

  it("refuses a payment intent that belongs to a different order", async () => {
    payments.fetchPaymentIntent.mockResolvedValue({
      outcome: "ok",
      paymentIntent: intent({ orderRef: "order-2" }),
    });

    const state = await confirmCodCollectionAction(
      idle,
      form({ orderId: "order-1", paymentIntentId: "intent-1" }),
    );

    expect(state.status).toBe("error");
    expect(payments.confirmCodCollection).not.toHaveBeenCalled();
  });

  it("maps a failed read of the payment intent to a form error and never collects", async () => {
    payments.fetchPaymentIntent.mockResolvedValue({ outcome: "not_found" });

    const state = await confirmCodCollectionAction(
      idle,
      form({ orderId: "order-1", paymentIntentId: "intent-1" }),
    );

    expect(state.status).toBe("error");
    expect(payments.confirmCodCollection).not.toHaveBeenCalled();
  });

  it("maps a 409 from the API to a form error and does not refresh", async () => {
    payments.confirmCodCollection.mockResolvedValue({
      outcome: "conflict",
      message: "The collected amount must equal the amount due",
    });

    const state = await confirmCodCollectionAction(
      idle,
      form({ orderId: "order-1", paymentIntentId: "intent-1" }),
    );

    expect(state).toMatchObject({
      status: "error",
      message: "The collected amount must equal the amount due",
    });
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("runBulkOrderAction (order operations Part 1)", () => {
  beforeEach(() => {
    orders.bulkOrders.mockReset().mockResolvedValue({
      outcome: "ok",
      data: { results: [{ orderId: "o-1", outcome: "ok" }] },
    });
  });

  it("sends the deduped ids with one fresh key, returns the results and refreshes the list", async () => {
    const state = await runBulkOrderAction("archive", ["o-1", "o-1"]);

    expect(state).toEqual({ status: "done", results: [{ orderId: "o-1", outcome: "ok" }] });
    expect(orders.bulkOrders).toHaveBeenCalledWith("archive", ["o-1"], expect.any(String));
    expect(revalidatePath).toHaveBeenCalledWith("/orders");
  });

  it("refuses an unknown action, no ids or more than 50 without calling the API", async () => {
    for (const [action, ids] of [
      ["cancel", ["o-1"]],
      ["archive", []],
      ["archive", Array.from({ length: 51 }, (_, i) => `o-${i}`)],
    ] as const) {
      expect((await runBulkOrderAction(action, ids)).status).toBe("error");
    }
    expect(orders.bulkOrders).not.toHaveBeenCalled();
  });

  it("turns a 403 into the form's forbidden message and does not refresh", async () => {
    orders.bulkOrders.mockResolvedValue({ outcome: "forbidden" });
    const state = await runBulkOrderAction("mark_cod_collected", ["o-1"]);
    expect(state.status).toBe("error");
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});

describe("runBulkOrderAction — Fulfill is a fulfilment write (wave 3b-1b-2)", () => {
  const page = (supportsPartialFulfillment: boolean | undefined) => ({
    outcome: "ok",
    items: [],
    pageInfo: { hasNextPage: false, endCursor: null },
    ...(supportsPartialFulfillment === undefined ? {} : { supportsPartialFulfillment }),
  });
  const FULFIL_SCREENS = [
    "/",
    "/analytics",
    "/orders",
    "/orders/o-1",
    "/orders/o-1/fulfillment",
    "/orders/o-1/shipment",
    "/orders/o-2",
    "/orders/o-2/fulfillment",
    "/orders/o-2/shipment",
  ];
  const revalidated = () =>
    [...new Set(revalidatePath.mock.calls.map((call) => String(call[0])))].sort();

  beforeEach(() => {
    revalidatePath.mockReset();
    orders.fetchOrdersPage.mockReset().mockResolvedValue(page(true));
    orders.bulkOrders.mockReset().mockResolvedValue({
      outcome: "ok",
      data: { results: [{ orderId: "o-1", outcome: "ok" }] },
    });
  });

  it("with partial ON, the new UI version goes through, the bulk write happens and EVERY fulfilment screen is revalidated", async () => {
    const state = await runBulkOrderAction("fulfill", ["o-1", "o-2"], undefined, "w3b1b2");

    expect(state.status).toBe("done");
    expect(orders.bulkOrders).toHaveBeenCalledWith("fulfill", ["o-1", "o-2"], expect.any(String));
    expect(revalidated()).toEqual([...FULFIL_SCREENS].sort());
  });

  it("with partial ON, an OLD three-argument caller is a reload-required refusal: zero mutation, zero revalidation", async () => {
    const state = await runBulkOrderAction("fulfill", ["o-1"], undefined);

    expect(state).toEqual({
      status: "error",
      message: en.fulfillmentGuard.reloadRequired,
    });
    expect(await runBulkOrderAction("fulfill", ["o-1"], undefined, "w3b1b1")).toMatchObject({
      status: "error",
      message: en.fulfillmentGuard.reloadRequired,
    });
    expect(orders.bulkOrders).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("with partial OFF (or an old API), the old call still works", async () => {
    for (const flag of [false, undefined]) {
      orders.fetchOrdersPage.mockResolvedValue(page(flag));
      orders.bulkOrders.mockClear();
      expect((await runBulkOrderAction("fulfill", ["o-1"])).status).toBe("done");
      expect(orders.bulkOrders).toHaveBeenCalledTimes(1);
    }
  });

  it("re-reads the CURRENT list capability per request, and a failed read fails closed", async () => {
    orders.fetchOrdersPage.mockResolvedValue({ outcome: "error", message: "down" });
    expect(await runBulkOrderAction("fulfill", ["o-1"], undefined, "w3b1b2")).toEqual({
      status: "error",
      message: en.fulfillmentGuard.capabilityUnavailable,
    });
    orders.fetchOrdersPage.mockResolvedValue({ outcome: "unauthorized" });
    expect((await runBulkOrderAction("fulfill", ["o-1"], undefined, "w3b1b2")).status).toBe(
      "error",
    );
    expect(orders.fetchOrdersPage).toHaveBeenCalledTimes(2);
    expect(orders.bulkOrders).not.toHaveBeenCalled();
  });

  it("a refused or failed bulk fulfil write still revalidates (a write may have happened)", async () => {
    orders.bulkOrders.mockResolvedValue({ outcome: "error", message: "boom", status: 503 });
    const state = await runBulkOrderAction("fulfill", ["o-1", "o-2"], undefined, "w3b1b2");
    expect(state.status).toBe("error");
    expect(revalidated()).toEqual([...FULFIL_SCREENS].sort());
  });

  it("a REJECTED bulk fulfil write (it may have created fulfilments first) revalidates and fails as an error state", async () => {
    orders.bulkOrders.mockRejectedValue(new Error("socket hang up"));
    const state = await runBulkOrderAction("fulfill", ["o-1", "o-2"], undefined, "w3b1b2");
    expect(state).toEqual({ status: "error", message: en.formErrors.unexpected });
    expect(revalidated()).toEqual([...FULFIL_SCREENS].sort());
  });

  it("an unrelated bulk action's rejection is left exactly as it was (it still throws, nothing revalidated)", async () => {
    orders.bulkOrders.mockRejectedValue(new Error("socket hang up"));
    await expect(runBulkOrderAction("archive", ["o-1"])).rejects.toThrow("socket hang up");
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it("the other bulk actions never read the capability and ignore the UI version", async () => {
    await runBulkOrderAction("archive", ["o-1"], undefined, "anything");
    expect(orders.fetchOrdersPage).not.toHaveBeenCalled();
    expect(orders.bulkOrders).toHaveBeenCalledWith("archive", ["o-1"], expect.any(String));
  });
});

describe("archiveOrderAction / unarchiveOrderAction", () => {
  beforeEach(() => {
    orders.archiveOrder.mockReset().mockResolvedValue({ outcome: "ok", data: {} });
    orders.unarchiveOrder.mockReset().mockResolvedValue({ outcome: "ok", data: {} });
  });

  it("archives the order named in the form and refreshes the list and the page", async () => {
    expect(await archiveOrderAction(idle, form({ orderId: "order-1" }))).toEqual({
      status: "success",
    });
    expect(orders.archiveOrder).toHaveBeenCalledWith("order-1", expect.any(String));
    expect(revalidatePath).toHaveBeenCalledWith("/orders");
    expect(revalidatePath).toHaveBeenCalledWith("/orders/order-1");
  });

  it("unarchives, and refuses a form without an order id", async () => {
    expect(await unarchiveOrderAction(idle, form({ orderId: "order-1" }))).toEqual({
      status: "success",
    });
    expect((await archiveOrderAction(idle, form({}))).status).toBe("error");
  });
});

describe("runBulkOrderAction with tags (order operations Part 2)", () => {
  it("passes the tags for add_tags / remove_tags and nothing extra for the others", async () => {
    orders.bulkOrders.mockResolvedValue({ outcome: "ok", data: { results: [] } });
    await runBulkOrderAction("add_tags", ["o-1"], ["VIP", " "]);
    expect(orders.bulkOrders).toHaveBeenLastCalledWith("add_tags", ["o-1"], expect.any(String), [
      "VIP",
    ]);
    await runBulkOrderAction("archive", ["o-1"]);
    expect(orders.bulkOrders).toHaveBeenLastCalledWith("archive", ["o-1"], expect.any(String));
  });

  it("refuses add_tags without tags, or with more than 20", async () => {
    orders.bulkOrders.mockClear();
    expect((await runBulkOrderAction("add_tags", ["o-1"])).status).toBe("error");
    const many = Array.from({ length: 21 }, (_, i) => `t${i}`);
    expect((await runBulkOrderAction("remove_tags", ["o-1"], many)).status).toBe("error");
    expect(orders.bulkOrders).not.toHaveBeenCalled();
  });
});

describe("refundOrderAction revalidation (wave 3b-1a R11)", () => {
  const refund = () => refundOrderAction(idle, form({ orderId: "order-1" }));
  const bothPaths = () => {
    expect(revalidatePath).toHaveBeenCalledTimes(2);
    expect(revalidatePath).toHaveBeenCalledWith("/orders");
    expect(revalidatePath).toHaveBeenCalledWith("/orders/order-1");
  };

  beforeEach(() => {
    orders.refundOrder.mockReset();
  });

  it("success: revalidates the list and the order, and reports success", async () => {
    expect.hasAssertions();
    orders.refundOrder.mockResolvedValue({ outcome: "ok", data: PAID });

    expect(await refund()).toEqual({ status: "success" });
    expect(orders.refundOrder).toHaveBeenCalledWith("order-1", expect.any(String));
    bothPaths();
  });

  it("a resolved 5xx (error after the payment may have moved): revalidates both paths and shows an error, never success", async () => {
    expect.hasAssertions();
    orders.refundOrder.mockResolvedValue({
      outcome: "error",
      message: "Admin API responded with status 500",
      status: 500,
      code: "REFUND_NOT_RECORDED",
    });

    const state = await refund();

    expect(state.status).toBe("error");
    expect(JSON.stringify(state)).not.toContain("REFUND_NOT_RECORDED");
    bothPaths();
  });

  const PAID = { refundId: "refund-1", refundedMinor: 1000 };
  const SENT = { state: "unconfirmed", refundId: "refund-1", amountMinor: 1000, currency: "EGP" };
  const ATTEMPT = "7a1b0c9d-1111-4222-8333-444455556666";
  const conflict = (code?: string) => ({ outcome: "conflict", message: "server text", code });

  it.each([
    ["paid", { outcome: "ok", data: PAID }, { status: "success" }],
    [
      "sent but not confirmed",
      { outcome: "ok", data: SENT },
      { status: "error", kind: "unknown", pending: "keep", message: en.refundState.justSent },
    ],
    [
      "refused",
      conflict("REFUND_REFUSED"),
      { status: "error", kind: "refused", pending: "clear", message: en.refundState.refused },
    ],
    [
      "another one is not confirmed",
      conflict("REFUND_UNCONFIRMED"),
      { pending: "clear_if_new", message: en.refundState.anotherUnconfirmed },
    ],
    [
      "nothing to refund",
      conflict("NOT_REFUNDABLE"),
      { pending: "clear_if_new", message: en.refundState.notRefundable },
    ],
    ["an unknown refusal", conflict("NEW"), { pending: "keep", message: en.refundState.lost }],
    ["a refusal without a code", conflict(), { pending: "keep", message: en.refundState.lost }],
    [
      "paid, not recorded",
      { outcome: "error", message: "x", status: 500, code: "REFUND_NOT_RECORDED" },
      { kind: "unknown", pending: "keep", message: en.refundState.notRecorded },
    ],
    [
      "a timeout or a server failure",
      { outcome: "error", message: "x", status: 502 },
      { kind: "unknown", pending: "keep", message: en.refundState.lost },
    ],
    [
      "not allowed",
      { outcome: "forbidden" },
      { pending: "keep", message: en.formErrors.forbidden },
    ],
    [
      "signed out",
      { outcome: "unauthorized" },
      { pending: "keep", message: en.formErrors.unauthorized },
    ],
    ["no such order", { outcome: "not_found" }, { pending: "keep" }],
    ["invalid", { outcome: "invalid", fields: [] }, { pending: "keep" }],
  ])("%s: what is said, and whether the attempt is over", async (_name, result, expected) => {
    expect.hasAssertions();
    orders.refundOrder.mockResolvedValue(result);

    const state = await refundOrderAction(idle, form({ orderId: "order-1", attemptId: ATTEMPT }));

    expect(state).toMatchObject(expected);
    if (state.status === "error") expect(state).toMatchObject({ sent: true, fieldErrors: {} });
    expect(JSON.stringify(state)).not.toContain("server text");
    expect(orders.refundOrder).toHaveBeenCalledWith("order-1", expect.any(String), ATTEMPT);
    bothPaths();
  });

  it("a malformed attempt id is never sent, with or without it", async () => {
    expect.hasAssertions();
    expect(
      await refundOrderAction(idle, form({ orderId: "order-1", attemptId: "attempt" })),
    ).toMatchObject({ status: "error", sent: false });
    expect(orders.refundOrder).not.toHaveBeenCalled();
  });

  it("sends only for the account the page was opened with", async () => {
    expect.hasAssertions();
    orders.refundOrder.mockResolvedValue({ outcome: "ok", data: PAID });
    const page = { orderId: "order-1", pageTenantId: "tenant-1", pagePrincipalId: "staff-1" };
    for (const session of [
      null,
      { tenantId: "tenant-2", principalId: "staff-1" },
      { tenantId: "tenant-1", principalId: "staff-2" },
    ]) {
      readSession.mockResolvedValue(session);
      expect(await refundOrderAction(idle, form(page))).toMatchObject({
        status: "error",
        sent: false,
        pending: "keep",
      });
    }
    expect(orders.refundOrder).not.toHaveBeenCalled();
    readSession.mockResolvedValue({ tenantId: "tenant-1", principalId: "staff-1" });
    expect(await refundOrderAction(idle, form(page))).toEqual({ status: "success" });
  });

  it.each([
    ["conflict", { outcome: "conflict", message: "This order has nothing left to refund." }],
    ["forbidden", { outcome: "forbidden" }],
    ["not_found", { outcome: "not_found" }],
    ["unauthorized", { outcome: "unauthorized" }],
    ["invalid", { outcome: "invalid", fields: [] }],
  ])("a %s answer: revalidates both paths and shows an error", async (_name, result) => {
    expect.hasAssertions();
    orders.refundOrder.mockResolvedValue(result);

    expect((await refund()).status).toBe("error");
    bothPaths();
  });

  it("a rejection after dispatch: revalidates both paths and returns the generic safe error", async () => {
    expect.hasAssertions();
    orders.refundOrder.mockRejectedValue(new Error("socket hang up at 10.0.0.3:5432 hunter2"));

    const state = await refund();

    expect(state).toEqual({
      status: "error",
      message: en.refundState.lost,
      fieldErrors: {},
      kind: "unknown",
      sent: true,
      pending: "keep",
    });
    expect(JSON.stringify(state)).not.toContain("hunter2");
    bothPaths();
  });

  it("an empty order id: no API call, no revalidation, and a visible error", async () => {
    expect.hasAssertions();

    const state = await refundOrderAction(idle, form({ orderId: "" }));

    expect(state.status).toBe("error");
    expect(orders.refundOrder).not.toHaveBeenCalled();
    expect(revalidatePath).not.toHaveBeenCalled();
  });
});
