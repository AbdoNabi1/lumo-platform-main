import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RefundRefusedError } from "@platform/contracts";
import type { InventoryController } from "@platform/inventory";
import { InMemoryOrderRefundRequestRepository, type OrderController } from "@platform/orders";
import { logger } from "@platform/utils";
import { adminStaff, HARNESS_TENANT } from "./testing/orders-harness";
import {
  OTHER_TENANT,
  refundHttpHarness,
  SECOND,
  type RefundHttpHarness,
  type SentRequest,
} from "./testing/refund-http-harness";

/**
 * Wave 3b-2b: the refund page's two routes over the real HTTP pipeline. The order: 3 toys at 10.00, shipping 5.00,
 * all 3 toys reserved in stock.
 */

const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const B = "bbbbbbbb-0000-4000-8000-00000000000b";

let h: RefundHttpHarness;
let orderId: string;
let paymentIntentId: string;
let lineId: string;
let stock: InventoryController;

const context = (request?: SentRequest) =>
  h.send("GET", `/orders/${orderId}/refund-context`, request);
/** The one line's numbers, and the money, as the page shows them. */
const page = async () => {
  const { body } = await context();
  const [line] = body["lines"] as readonly Record<string, unknown>[];
  return {
    left: line?.["unfulfilled"],
    refunded: line?.["refunded"],
    refundableMinor: body["refundableMinor"],
    shipping: body["shipping"],
  };
};
const press = (overrides: Record<string, unknown> = {}, request: SentRequest = {}) =>
  h.send("POST", `/orders/${orderId}/refunds`, {
    ...request,
    body: {
      attemptId: A,
      amountMinor: 2_500,
      currency: "EGP",
      shippingMinor: 500,
      lines: [{ orderItemId: lineId, from: "unfulfilled", quantity: 2 }],
      notifyCustomer: true,
      ...overrides,
    },
  });
const money = { amountMinor: 100, shippingMinor: 0, lines: [] };
const keyOf = (attemptId: string) => `${orderId}:order-refund:${attemptId}`;
const reserved = async () => {
  const rows = await stock.listByProduct({ tenantId: HARNESS_TENANT, productId: "p-1" });
  return (rows.body as readonly { readonly stockLevel: { readonly reserved: number } }[])[0]
    ?.stockLevel.reserved;
};
const unanswered = () => {
  throw new Error("socket hang up");
};

beforeEach(async () => {
  expect.hasAssertions();
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(() => undefined);
  }
  h = await refundHttpHarness();
  ({ orderId, paymentIntentId } = await h.paidOrder("stripe", { quantity: 3, shippingMinor: 500 }));
  const { body } = await context();
  lineId = String((body["lines"] as readonly Record<string, unknown>[])[0]?.["orderItemId"]);
  stock = (h.admin.inventory as unknown as { readonly inventory: InventoryController }).inventory;
  const row = { tenantId: HARNESS_TENANT, productId: "p-1", warehouseId: "wh-1" };
  await stock.receive({ ...row, quantity: 10 });
  await stock.reserve({ ...row, quantity: 3, reference: orderId });
});
afterEach(async () => {
  await h.close();
  vi.restoreAllMocks();
});

describe("what the page shows", () => {
  it("the units, the shipping and the money that can go back", async () => {
    const answer = await context({ role: "viewer" });
    expect(answer).toMatchObject({
      status: 200,
      body: {
        refundUiVersion: "w3b2b",
        orderId,
        currency: "EGP",
        provider: "stripe",
        refundableMinor: 3_500,
        canRefund: true,
        estimated: false,
        shipping: { paidMinor: 500, refundedMinor: 0 },
        lines: [{ name: "Toy", ordered: 3, netMinor: 3_000, unfulfilled: 3, fulfilled: 0 }],
      },
    });
    expect(answer.body).not.toHaveProperty("unconfirmedRefund");
    expect(answer.body).not.toHaveProperty("money");
  });

  it("another shop's order is not found", async () => {
    expect((await context({ tenant: OTHER_TENANT })).status).toBe(404);
    expect((await press({}, { tenant: OTHER_TENANT })).status).toBe(404);
  });

  it("an order without a linked payment has nothing to return here", async () => {
    const placed = await h.send("POST", "/orders", {
      body: {
        customerRef: "customer-1",
        currency: "EGP",
        items: [{ productId: "p-1", name: "Toy", unitPriceAmountMinor: 1000, quantity: 1 }],
        shippingAddress: { line1: "1 Main St", city: "Cairo", postalCode: "11511", country: "EG" },
      },
    });
    orderId = String(placed.body["orderId"]);
    expect((await context()).body).toMatchObject({ provider: null, canRefund: false });
    expect(await press(money)).toMatchObject({ status: 409, body: { code: "NOT_REFUNDABLE" } });
  });
});

describe("a refund", () => {
  it("returns the chosen amount once, records it, and puts the units back on sale", async () => {
    const answer = await press({ reason: " torn box " });
    expect(answer).toMatchObject({ status: 200, body: { orderId, refundedMinor: 2_500 } });
    expect(h.provider.refunds).toMatchObject([{ amountMinor: 2_500 }]);
    expect(await h.recordsOf(orderId)).toMatchObject([{ amountMinor: 2_500 }]);
    expect((await h.intentOf(paymentIntentId)).refunds[0]?.idempotencyKey).toBe(keyOf(A));
    expect(await reserved()).toBe(1);
    expect(await page()).toEqual({
      left: 1,
      refunded: 2,
      refundableMinor: 1_000,
      shipping: { paidMinor: 500, refundedMinor: 500 },
    });

    expect(await press({ attemptId: A.toUpperCase(), reason: "torn box" })).toEqual(answer);
    expect(h.provider.refunds).toHaveLength(1);
    expect(await reserved()).toBe(1);
  });

  it("the refund mail looks up what staff chose under the refund's key", async () => {
    const read = vi.spyOn(InMemoryOrderRefundRequestRepository.prototype, "findByKey");
    await press({ notifyCustomer: false });
    const mailReads = read.mock.calls.filter((call) => call.length === 2);
    expect(mailReads).toEqual([[keyOf(A), HARNESS_TENANT]]);
  });

  it.each([
    [
      "more units than are left",
      { lines: [["unfulfilled", 4]] },
      "REFUND_QUANTITIES_CHANGED",
      "lines",
    ],
    [
      "more shipping than was paid",
      { shippingMinor: 501 },
      "REFUND_SHIPPING_TOO_HIGH",
      "shippingMinor",
    ],
    [
      "more money than is left",
      { amountMinor: 3_501 },
      "REFUND_AMOUNT_TOO_HIGH",
      "refundableMinor",
    ],
    ["another currency", { currency: "USD" }, "NOT_REFUNDABLE", "message"],
  ] as const)("%s: refused, nothing stored or sent", async (_name, change, code, fact) => {
    const lines =
      "lines" in change
        ? change.lines.map(([from, quantity]) => ({ orderItemId: lineId, from, quantity }))
        : [];
    const answer = await press({ ...change, lines });
    expect(answer).toMatchObject({ status: 409, body: { code } });
    expect(answer.body).toHaveProperty(fact);
    expect(h.provider.refunds).toEqual([]);
    expect(await page()).toMatchObject({ left: 3, refundableMinor: 3_500 });
  });

  it("the same attempt with other content is refused, also one the older route made", async () => {
    await press();
    expect(await press({ amountMinor: 2_400 })).toMatchObject({
      status: 409,
      body: { code: "REFUND_ATTEMPT_MISMATCH" },
    });
    await h.seedRefund(paymentIntentId, {
      key: keyOf(B),
      amountMinor: 100,
      sentAgoMs: SECOND,
      settled: "failed",
    });
    expect(await press({ ...money, attemptId: B })).toMatchObject({
      status: 409,
      body: { code: "REFUND_ATTEMPT_MISMATCH" },
    });
    expect(h.provider.refunds).toHaveLength(1);
  });

  it("two presses at once pay once", async () => {
    const answers = await Promise.all([press(), press()]);
    expect(answers.map((answer) => answer.status)).toContain(200);
    expect(h.provider.refunds).toHaveLength(1);
    expect(await page()).toMatchObject({ left: 1 });
  });

  it("refused by the provider: a 409, the units stay with the order", async () => {
    h.provider.onRefund = () => {
      throw new RefundRefusedError("card closed");
    };
    const closed = vi.spyOn(InMemoryOrderRefundRequestRepository.prototype, "settle");
    expect(await press()).toMatchObject({ status: 409, body: { code: "REFUND_REFUSED" } });
    // At once, not only when somebody next opens the page.
    expect(closed.mock.calls.map(([id, to]) => [id, to])).toEqual([[A, "void"]]);
    expect(await page()).toMatchObject({ left: 3, refunded: 0, refundableMinor: 3_500 });
    expect(await reserved()).toBe(3);
    h.provider.onRefund = () => {};
    expect(await press()).toMatchObject({ status: 409, body: { code: "REFUND_REFUSED" } });
    expect((await press({ attemptId: B })).status).toBe(200);
    expect(h.provider.refunds).toHaveLength(2);
  });
});

describe("a refund nobody confirmed", () => {
  it("is a 202, keeps its units, blocks another, and is finished by the same attempt once paid", async () => {
    h.provider.onRefund = unanswered;
    const answer = await press();
    const [row] = (await h.intentOf(paymentIntentId)).refunds;
    const refundId = row?.id.toString() ?? "";
    expect(answer).toEqual({
      status: 202,
      body: { state: "unconfirmed", refundId, amountMinor: 2_500, currency: "EGP" },
    });
    expect((await context()).body).toMatchObject({
      canRefund: false,
      unconfirmedRefund: { refundId },
    });
    h.advance(120 * SECOND);
    expect(await page()).toMatchObject({ left: 1, refunded: 2 });
    expect(await reserved()).toBe(3);
    expect(await press({ ...money, attemptId: B })).toMatchObject({
      status: 409,
      body: { code: "REFUND_UNCONFIRMED", refundId },
    });

    (await h.intentOf(paymentIntentId)).completeRefund(refundId, crypto.randomUUID(), new Date());
    expect(await press()).toMatchObject({ status: 200, body: { refundedMinor: 2_500 } });
    expect(await reserved()).toBe(1);
    expect(h.provider.refunds).toHaveLength(1);
  });
});

describe("the order page afterwards", () => {
  const orderPage = async () => {
    const { status, body } = await h.send("GET", `/orders/${orderId}`, { role: "viewer" });
    expect(status).toBe(200);
    const [item] = body["items"] as readonly Record<string, unknown>[];
    return {
      units: [item?.["quantity"], item?.["refundedQuantity"], item?.["refundPendingQuantity"]],
      refunds: body["refunds"],
    };
  };

  it("names who refunded what and why, and marks the units", async () => {
    expect((await orderPage()).units).toEqual([3, 0, 0]);
    await press({ reason: "torn box", notifyCustomer: false }, { role: "operator" });
    await press({ ...money, attemptId: B }, { role: "admin" });
    const line = { orderItemId: lineId, from: "unfulfilled", quantity: 2 };
    expect(await orderPage()).toMatchObject({
      units: [3, 2, 0],
      refunds: [
        {
          amountMinor: 2_500,
          detail: {
            staffName: "Ahmed",
            reason: "torn box",
            shippingMinor: 500,
            notifyCustomer: false,
            lines: [line],
          },
        },
        { amountMinor: 100, detail: { staffName: null, reason: null, lines: [] } },
      ],
    });
    const slips = await h.send("GET", `/orders/packing-slips?ids=${orderId}`);
    expect(slips.body["slips"]).toMatchObject([{ lines: [{ title: "Toy", quantity: 1 }] }]);
  });

  it("an unconfirmed refund's units wait; they are not called refunded", async () => {
    h.provider.onRefund = unanswered;
    expect((await press()).status).toBe(202);
    expect(await orderPage()).toEqual({ units: [3, 0, 2], refunds: [] });
  });

  it("a refund staff chose nothing for has no detail", async () => {
    const answer = await h.send("POST", `/orders/${orderId}/refund`, { body: { attemptId: B } });
    expect(answer.status).toBe(200);
    const { refunds } = await orderPage();
    expect(refunds).toMatchObject([{ amountMinor: 3_500 }]);
    expect((refunds as readonly object[])[0]).not.toHaveProperty("detail");
  });

  it("the choices cannot be read: a 503, never units that look unrefunded", async () => {
    vi.spyOn(InMemoryOrderRefundRequestRepository.prototype, "listByOrder").mockRejectedValue(
      new Error("db down"),
    );
    expect((await h.send("GET", `/orders/${orderId}`)).status).toBe(503);
  });
});

describe("a refund that stopped half way", () => {
  /** Stored, then the process died before Payments heard of it. */
  const crash = async () => {
    vi.spyOn(h.payments, "refundLifecycle").mockRejectedValueOnce(new Error("process gone"));
    expect((await press()).status).toBe(502);
    expect(h.provider.refunds).toEqual([]);
  };
  const fulfilAll = () =>
    h.admin.fulfillment.create(adminStaff, {
      tenantId: HARNESS_TENANT,
      orderRef: orderId,
      items: [{ productRef: "p-1", quantity: 3, orderItemRef: lineId }],
    });

  it("the same attempt sends it, once", async () => {
    await crash();
    expect(await page()).toMatchObject({ left: 1 });
    expect((await press()).status).toBe(200);
    expect(h.provider.refunds).toHaveLength(1);
    expect(await reserved()).toBe(1);
  });

  it("after a minute the page gives its units back, and that attempt can never pay", async () => {
    await crash();
    h.advance(60 * SECOND);
    expect(await page()).toMatchObject({ left: 3, refunded: 0 });
    expect(await press()).toMatchObject({ status: 409, body: { code: "REFUND_REFUSED" } });
    expect(h.provider.refunds).toEqual([]);
  });

  it("a parcel cannot take its units, until a minute has passed", async () => {
    await crash();
    expect((await fulfilAll()).status).toBeGreaterThanOrEqual(400);
    h.advance(60 * SECOND);
    expect((await fulfilAll()).status).toBe(201);
  });

  it("closing the request fails after the money moved: still a success, not a second payment", async () => {
    vi.spyOn(InMemoryOrderRefundRequestRepository.prototype, "settle").mockRejectedValue(
      new Error("database away"),
    );
    expect((await press()).status).toBe(200);
    expect(await reserved()).toBe(3);
    vi.mocked(InMemoryOrderRefundRequestRepository.prototype.settle).mockRestore();
    expect((await press()).status).toBe(200);
    expect(await reserved()).toBe(1);
    expect(h.provider.refunds).toHaveLength(1);
  });

  it.each(["findById", "insertIfAbsent"] as const)(
    "%s fails: a 503 and nothing is sent",
    async (method) => {
      vi.spyOn(InMemoryOrderRefundRequestRepository.prototype, method).mockRejectedValue(
        new Error("database away"),
      );
      expect((await press()).status).toBe(503);
      expect(h.provider.refunds).toEqual([]);
    },
  );
});

describe("the request itself", () => {
  it("operators may refund; viewers may not", async () => {
    expect((await press({}, { role: "viewer" })).status).toBe(403);
    expect(h.provider.refunds).toEqual([]);
    expect((await press({}, { role: "operator" })).status).toBe(200);
  });

  it.each([
    { attemptId: "x" },
    { amountMinor: 0 },
    { amountMinor: 1.5 },
    { shippingMinor: -1 },
    { currency: "EG" },
    { reason: " " },
    { reason: "x".repeat(501) },
    { notifyCustomer: undefined },
    { lines: undefined },
    { extra: 1 },
    { lines: [{ orderItemId: A, from: "shipped", quantity: 1 }] },
    { lines: [{ orderItemId: A, from: "fulfilled", quantity: 0 }] },
    {
      lines: [
        { orderItemId: A, from: "fulfilled", quantity: 1 },
        { orderItemId: A.toUpperCase(), from: "fulfilled", quantity: 1 },
      ],
    },
  ])("a malformed body is a 422 and refunds nothing: %j", async (change) => {
    expect((await press(change)).status).toBe(422);
    expect(h.provider.refunds).toEqual([]);
  });
});

describe("an order with a discount", () => {
  /** Two lines of 500.00 with 100.00 off the order; `discounts` is what each line recorded. */
  async function discounted(
    discounts: readonly (number | undefined)[],
    tax: { readonly taxMinor: number; readonly taxIncluded?: boolean } = { taxMinor: 0 },
  ) {
    const orders = (h.admin.orders as unknown as { readonly orders: OrderController }).orders;
    const address = { line1: "1 Main St", city: "Cairo", postalCode: "11511", country: "EG" };
    const onTop = tax.taxIncluded === true ? 0 : tax.taxMinor;
    const placed = await orders.createFromCheckout({
      tenantId: HARNESS_TENANT,
      checkoutRef: "checkout-line-discounts",
      customerRef: "customer-1",
      currency: "EGP",
      items: discounts.map((discountMinor, index) => ({
        productId: `p-${String(index + 1)}`,
        name: index === 0 ? "Tee" : "Cap",
        unitPriceAmountMinor: 50_000,
        quantity: 1,
        ...(discountMinor === undefined ? {} : { discountMinor }),
      })),
      billingAddress: address,
      shippingAddress: address,
      totals: {
        subtotalMinor: 100_000,
        ...tax,
        shippingMinor: 0,
        discountMinor: 10_000,
        totalMinor: 90_000 + onTop,
      },
    });
    orderId = String((placed.body as { readonly orderId: string }).orderId);
    const { body } = await context();
    const lines = body["lines"] as readonly { readonly name: string; readonly netMinor: number }[];
    return {
      estimated: body["estimated"],
      net: Object.fromEntries(lines.map((line) => [line.name, line.netMinor])),
    };
  }

  it("recorded line by line: exact amounts, nothing to check", async () => {
    expect(await discounted([10_000, 0])).toEqual({
      estimated: false,
      net: { Tee: 40_000, Cap: 50_000 },
    });
  });

  it("recorded, with a tax added on top: the tax is shared, so still a suggestion", async () => {
    expect(await discounted([10_000, 0], { taxMinor: 1_260 })).toEqual({
      estimated: true,
      net: { Tee: 40_560, Cap: 50_700 },
    });
  });

  it("recorded, with the tax inside the prices: exact", async () => {
    expect(await discounted([10_000, 0], { taxMinor: 1_260, taxIncluded: true })).toEqual({
      estimated: false,
      net: { Tee: 40_000, Cap: 50_000 },
    });
  });

  it("not recorded: shared in proportion and marked, as before", async () => {
    expect(await discounted([undefined, undefined])).toEqual({
      estimated: true,
      net: { Tee: 45_000, Cap: 45_000 },
    });
  });
});
