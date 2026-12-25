import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FulfillmentController, FulfillmentOrder } from "@platform/fulfillment";
import { RefundRefusedError } from "@platform/contracts";
import type { InventoryController, InventoryItem } from "@platform/inventory";
import type { ShippingController } from "@platform/shipping";
import { InMemoryOrderCancellationRepository } from "@platform/orders";
import { logger } from "@platform/utils";
import { AdminGuard } from "../interfaces/admin-guard";
import { adminStaff, HARNESS_TENANT } from "./testing/orders-harness";
import {
  MINUTE,
  OTHER_TENANT,
  refundHttpHarness,
  type HttpAnswer,
  type RefundHttpHarness,
  type SentRequest,
} from "./testing/refund-http-harness";

/** Wave 3b-3: Shopify's "Cancel order" over the real HTTP pipeline. The order: 3 toys at 10.00, shipping 5.00. */

const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const B = "bbbbbbbb-0000-4000-8000-00000000000b";
const PRODUCT = "00000000-0000-4000-8000-000000000c01";
const VARIANT = "00000000-0000-4000-8000-000000000d01";
const TOTAL = 3_500;
const tenantId = HARNESS_TENANT;

let h: RefundHttpHarness;
let told: unknown[][];
let orderId: string;
let paymentIntentId: string;
let stock: InventoryController;
let fulfillment: FulfillmentController;

const inner = <T>(facade: unknown, name: string): T => (facade as Record<string, T>)[name] as T;

async function start(options: Parameters<RefundHttpHarness["paidOrder"]>[1] = {}, method?: "cod") {
  ({ orderId, paymentIntentId } = await h.paidOrder(method, {
    quantity: 3,
    shippingMinor: 500,
    item: { productId: PRODUCT, variantRef: VARIANT },
    ...options,
  }));
  const registered = await h.admin.inventory.registerWarehouse(adminStaff, {
    tenantId,
    name: "Cairo",
    code: "CAI",
  });
  const { warehouseId } = registered.body as { readonly warehouseId: string };
  const row = { tenantId, productId: PRODUCT, variantId: VARIANT, warehouseId };
  await stock.receive({ ...row, quantity: 10 });
  await stock.reserve({ ...row, quantity: 3, reference: orderId });
}

const shelf = async () => {
  const rows = await stock.listByProduct({ tenantId, productId: PRODUCT });
  const [row] = rows.body as readonly InventoryItem[];
  if (row === undefined) throw new Error("no stock row");
  return { onHand: row.stockLevel.onHand, reserved: row.stockLevel.reserved };
};
const fulfil = async (quantity: number, to?: "picking" | "shipped"): Promise<string> => {
  const context = await h.send("GET", `/orders/${orderId}/refund-context`);
  const [line] = context.body["lines"] as readonly { readonly orderItemId: string }[];
  const created = await fulfillment.create({
    tenantId,
    orderRef: orderId,
    items: [
      { productRef: PRODUCT, variantRef: VARIANT, quantity, orderItemRef: line?.orderItemId ?? "" },
    ],
  });
  const { fulfillmentOrderId } = created.body as { readonly fulfillmentOrderId: string };
  if (to === "picking") {
    for (const toStatus of ["reservation_requested", "confirmed", "picking_started"] as const) {
      const moved = await fulfillment.advance({ tenantId, fulfillmentOrderId, toStatus });
      expect(moved.status).toBe(200);
    }
  }
  if (to === "shipped") {
    const shipped = await h.send("POST", `/fulfillments/${fulfillmentOrderId}/mark-shipped`, {
      body: {},
    });
    expect(shipped.status).toBe(200);
  }
  return fulfillmentOrderId;
};
const statusOf = async (fulfillmentOrderId: string) => {
  const all = await fulfillment.listByOrder({ tenantId, orderRef: orderId });
  return (all.body as readonly FulfillmentOrder[]).find(
    (one) => one.id.toString() === fulfillmentOrderId,
  )?.status.value;
};
const cancel = (
  body: Record<string, unknown> = {},
  sent: Omit<SentRequest, "body"> = {},
): Promise<HttpAnswer> =>
  h.send("POST", `/orders/${orderId}/cancel`, {
    ...sent,
    body: {
      attemptId: A,
      reason: "customer",
      note: "called to cancel",
      notifyCustomer: true,
      refund: "now",
      expectedRefundMinor: TOTAL,
      ...body,
    },
  });
const later = { refund: "later", expectedRefundMinor: undefined };
const none = { refund: "none", expectedRefundMinor: undefined };
const order = async () => (await h.send("GET", `/orders/${orderId}`)).body;

beforeEach(async () => {
  expect.hasAssertions();
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(() => undefined);
  }
  told = [];
  h = await refundHttpHarness(undefined, {
    partialFulfillmentEnabled: true,
    notifications: {
      notify: (...args) => {
        told.push(args);
        return Promise.resolve();
      },
    },
  });
  stock = inner(h.admin.inventory, "inventory");
  fulfillment = inner(h.admin.fulfillment, "fulfillment");
});
afterEach(async () => {
  await h.close();
  vi.restoreAllMocks();
});

describe("a paid order that has not shipped", () => {
  beforeEach(() => start());

  it("refund now: cancelled, everything returned once, the units back on sale, the customer told", async () => {
    expect(await shelf()).toEqual({ onHand: 10, reserved: 3 });
    expect(await cancel()).toEqual({
      status: 200,
      body: {
        orderId,
        status: "cancelled",
        refund: { state: "refunded", amountMinor: TOTAL, currency: "EGP" },
      },
    });
    expect(await order()).toMatchObject({ status: "cancelled", paymentStatus: "refunded" });
    expect(h.provider.refunds).toEqual([
      { amountMinor: TOTAL, idempotencyKey: expect.any(String) as string },
    ]);
    expect(await h.recordsOf(orderId)).toMatchObject([{ amountMinor: TOTAL }]);
    expect(await shelf()).toEqual({ onHand: 10, reserved: 0 });
    expect(told).toEqual([["customer-1", expect.any(String), "cancelled", tenantId, orderId]]);
  });

  it("the refund lists the units and the shipping, so the order page explains it", async () => {
    await cancel();
    expect((await order())["refunds"]).toMatchObject([
      {
        detail: {
          reason: "called to cancel",
          shippingMinor: 500,
          lines: [{ from: "unfulfilled", quantity: 3 }],
        },
      },
    ]);
  });

  it("the order is already cancelled when the provider is asked for the money", async () => {
    let seen: unknown;
    const asked = new Promise<void>((resolve) => {
      h.provider.onRefund = () => {
        void h.orders.getOrder({ tenantId, orderId }).then(({ body }) => {
          seen = (body as { readonly status: string }).status;
          resolve();
        });
      };
    });
    await cancel();
    await asked;
    expect(seen).toBe("cancelled");
  });

  it("later: cancelled, no money moves, and it can still be refunded from the refund page", async () => {
    expect((await cancel(later)).body["refund"]).toEqual({
      state: "later",
      amountMinor: TOTAL,
      currency: "EGP",
    });
    expect(h.provider.refunds).toEqual([]);
    expect(await order()).toMatchObject({
      status: "cancelled",
      paymentStatus: "paid",
      canRefund: true,
    });
    const refunded = await h.send("POST", `/orders/${orderId}/refunds`, {
      body: {
        attemptId: B,
        amountMinor: TOTAL,
        currency: "EGP",
        shippingMinor: 0,
        lines: [],
        notifyCustomer: false,
      },
    });
    expect(refunded.status).toBe(200);
    expect(await shelf()).toEqual({ onHand: 10, reserved: 0 });
  });

  it("work that already started stops, and its units are refunded too", async () => {
    const picking = await fulfil(2, "picking");
    const waiting = await fulfil(1);
    expect((await cancel()).status).toBe(200);
    expect(await statusOf(picking)).toBe("cancelled");
    expect(await statusOf(waiting)).toBe("cancelled");
    expect((await order())["refunds"]).toMatchObject([{ detail: { lines: [{ quantity: 3 }] } }]);
    expect(await shelf()).toEqual({ onHand: 10, reserved: 0 });
  });

  it("the provider refuses: still cancelled, and the money is still owed", async () => {
    h.provider.onRefund = () => {
      throw new RefundRefusedError("card closed");
    };
    expect((await cancel()).body["refund"]).toMatchObject({ state: "refused" });
    expect(await order()).toMatchObject({
      status: "cancelled",
      paymentStatus: "paid",
      canRefund: true,
    });
    expect(await h.recordsOf(orderId)).toEqual([]);
  });

  it("the provider's answer is lost: cancelled, and the money is unconfirmed, never sent again", async () => {
    h.provider.onRefund = () => {
      throw new Error("socket hang up");
    };
    expect((await cancel()).body["refund"]).toMatchObject({ state: "unconfirmed" });
    expect(await order()).toMatchObject({ status: "cancelled", canRefund: false });
    expect((await cancel()).body["refund"]).toMatchObject({ state: "unconfirmed" });
    expect(h.provider.refunds).toHaveLength(1);
  });

  it("the same press again gets the same answer: one payment, one cancellation", async () => {
    const first = await cancel();
    expect(await cancel()).toEqual(first);
    expect(h.provider.refunds).toHaveLength(1);
    expect(await h.recordsOf(orderId)).toHaveLength(1);
    expect(await cancel({ attemptId: B })).toMatchObject({
      status: 409,
      body: { code: "ORDER_ALREADY_CANCELLED" },
    });
    expect(h.provider.refunds).toHaveLength(1);
  });

  it("the server stopped between the cancellation and the money: the same press sends it once", async () => {
    const page = h.admin.orderRefundPage;
    vi.spyOn(page, "sendStored").mockRejectedValueOnce(new Error("process stopped"));
    expect((await cancel()).body["refund"]).toEqual({ state: "unconfirmed" });
    expect(h.provider.refunds).toEqual([]);
    expect((await cancel()).body["refund"]).toMatchObject({ state: "refunded" });
    expect(h.provider.refunds).toHaveLength(1);
  });

  it("another sum than staff were shown: refused, nothing changes", async () => {
    expect(await cancel({ expectedRefundMinor: TOTAL - 1 })).toMatchObject({
      status: 409,
      body: { code: "REFUND_AMOUNT_CHANGED", refundableMinor: TOTAL },
    });
    expect(await cancel(none)).toMatchObject({
      status: 409,
      body: { code: "REFUND_AMOUNT_CHANGED", refundableMinor: TOTAL },
    });
    expect(await order()).toMatchObject({ paymentStatus: "paid" });
    expect((await order())["status"]).not.toBe("cancelled");
    expect(await shelf()).toEqual({ onHand: 10, reserved: 3 });
  });

  it("partly refunded before: only what is left is returned", async () => {
    await h.send("POST", `/orders/${orderId}/refunds`, {
      body: {
        attemptId: B,
        amountMinor: 1_000,
        currency: "EGP",
        shippingMinor: 0,
        lines: [],
        notifyCustomer: false,
      },
    });
    expect((await cancel({ expectedRefundMinor: 2_500 })).body["refund"]).toMatchObject({
      state: "refunded",
      amountMinor: 2_500,
    });
    expect(h.provider.refunds.map((one) => one.amountMinor)).toEqual([1_000, 2_500]);
  });

  it("another refund is not confirmed: not now, but later is allowed", async () => {
    await h.seedRefund(paymentIntentId, { key: "other", amountMinor: 500, sentAgoMs: MINUTE });
    expect(await cancel()).toMatchObject({ status: 409, body: { code: "REFUND_UNCONFIRMED" } });
    expect((await cancel(later)).body["refund"]).toEqual({ state: "later" });
    expect(h.provider.refunds).toEqual([]);
  });

  it("the customer is told nothing when staff say so, also about the money", async () => {
    await cancel({ notifyCustomer: false });
    expect(told).toEqual([]);
  });

  it("part of it shipped: refused, nothing changes", async () => {
    await fulfil(1, "shipped");
    const open = await fulfil(1);
    expect(await cancel()).toMatchObject({
      status: 409,
      body: { code: "ORDER_ALREADY_SHIPPED" },
    });
    expect(await cancel(later)).toMatchObject({ body: { code: "ORDER_ALREADY_SHIPPED" } });
    expect(await statusOf(open)).toBe("created");
    expect(h.provider.refunds).toEqual([]);
  });

  it("an operator may cancel; a viewer may not", async () => {
    expect((await cancel({}, { role: "viewer" })).status).toBe(403);
    expect((await cancel({}, { role: null })).status).toBe(401);
    expect((await cancel({}, { role: "operator" })).status).toBe(200);
  });

  it("someone who may cancel but not refund: later works, now does not", async () => {
    const real = AdminGuard.prototype.ensure;
    vi.spyOn(AdminGuard.prototype, "ensure").mockImplementation(function (
      this: AdminGuard,
      principal,
      permission,
    ) {
      return permission === "orders:refund"
        ? Promise.resolve({ status: 403, body: { message: "Forbidden" } })
        : real.call(this, principal, permission);
    });
    expect((await cancel()).status).toBe(403);
    expect((await order())["status"]).not.toBe("cancelled");
    expect((await cancel(later)).status).toBe(200);
  });

  it("another shop's order is not found", async () => {
    expect((await cancel({}, { tenant: OTHER_TENANT })).status).toBe(404);
    expect(h.provider.refunds).toEqual([]);
  });

  it.each([
    ["an unknown reason", { reason: "bored" }],
    ["now without the sum", { expectedRefundMinor: undefined }],
    ["later with a sum", { refund: "later" }],
    ["a long note", { note: "x".repeat(501) }],
    ["another field", { restock: true }],
  ])("refuses %s", async (_name, body) => {
    expect((await cancel(body)).status).toBe(422);
  });
});

describe("a carrier label", () => {
  const parcel = async (fulfillmentRef: string): Promise<{ shipmentId: string }> => {
    const shipping = inner<ShippingController>(h.admin.shipping, "shipping");
    const created = await shipping.create({
      tenantId,
      fulfillmentRef,
      packages: [{ reference: "1", itemRefs: [PRODUCT], weightGrams: 1 }],
    });
    return created.body as { shipmentId: string };
  };

  it("one that exists blocks the cancellation, before the fulfilment knows of it too", async () => {
    await start();
    const { shipmentId } = await parcel(await fulfil(3, "picking"));
    const shipping = inner<ShippingController>(h.admin.shipping, "shipping");
    expect((await shipping.createLabel({ tenantId, shipmentId })).status).toBe(200);
    expect(await cancel()).toMatchObject({ status: 409, body: { code: "CARRIER_LABEL_ACTIVE" } });
    expect(h.provider.refunds).toEqual([]);
  });

  it("a parcel nobody asked a label for does not", async () => {
    await start();
    await parcel(await fulfil(3, "picking"));
    expect((await cancel()).status).toBe(200);
  });
});

describe("an order nobody paid", () => {
  it("is cancelled, its payment voided and its stock freed", async () => {
    await start({ unpaid: true });
    expect((await cancel(none)).body).toMatchObject({
      status: "cancelled",
      refund: { state: "none" },
    });
    expect(await order()).toMatchObject({ paymentStatus: "voided" });
    expect((await h.intentOf(paymentIntentId)).status.value).toBe("cancelled");
    expect(await shelf()).toEqual({ onHand: 10, reserved: 0 });
  });

  it("cash on delivery, already with the courier: allowed, and what left does not come back", async () => {
    await start({ unpaid: true }, "cod");
    const sent = await fulfil(2, "shipped");
    expect((await cancel(none)).status).toBe(200);
    expect(await statusOf(sent)).toBe("shipment_dispatched");
    expect(await shelf()).toEqual({ onHand: 8, reserved: 0 });
  });

  it("there is no money to return now", async () => {
    await start({ unpaid: true });
    expect(await cancel()).toMatchObject({ status: 409, body: { code: "NOT_REFUNDABLE" } });
  });

  it("cancelled the older way: no second cancellation", async () => {
    await start({ unpaid: true });
    await h.orders.advance({ tenantId, orderId, toStatus: "cancelled" });
    expect(await cancel(none)).toMatchObject({
      status: 409,
      body: { code: "ORDER_NOT_CANCELLABLE" },
    });
  });
});

it("cash that was collected is returned by hand: the refund is recorded", async () => {
  await start({}, "cod");
  expect((await cancel()).body["refund"]).toMatchObject({ state: "refunded", amountMinor: TOTAL });
  expect(await h.recordsOf(orderId)).toMatchObject([{ amountMinor: TOTAL }]);
});

describe("what the order page is told", () => {
  it("a paid order that has not shipped may be cancelled", async () => {
    await start();
    const body = await order();
    expect(body["cancel"]).toEqual({ allowed: true, paid: true, shippedUnpaid: false });
    expect(body).not.toHaveProperty("cancellation");
  });

  it("why it may not: shipped, a label, or over", async () => {
    await start();
    const picking = await fulfil(1, "picking");
    const shipping = inner<ShippingController>(h.admin.shipping, "shipping");
    const made = await shipping.create({
      tenantId,
      fulfillmentRef: picking,
      packages: [{ reference: "1", itemRefs: [PRODUCT], weightGrams: 1 }],
    });
    const { shipmentId } = made.body as { readonly shipmentId: string };
    await shipping.createLabel({ tenantId, shipmentId });
    expect((await order())["cancel"]).toMatchObject({ allowed: false, blockedBy: "label" });
    await fulfil(1, "shipped");
    expect((await order())["cancel"]).toMatchObject({ allowed: false, blockedBy: "shipped" });
  });

  it("cash on delivery with the courier: allowed, and it says that it left", async () => {
    await start({ unpaid: true }, "cod");
    await fulfil(2, "shipped");
    expect((await order())["cancel"]).toEqual({ allowed: true, paid: false, shippedUnpaid: true });
  });

  it("who cancelled it, when and why; the name, never the id", async () => {
    await start();
    await cancel({ reason: "inventory", note: "broken" }, { role: "operator" });
    const body = await order();
    expect(body["cancel"]).toMatchObject({ allowed: false, blockedBy: "closed" });
    expect(body["cancellation"]).toEqual({
      reason: "inventory",
      note: "broken",
      staffName: "Ahmed",
      notifyCustomer: true,
      at: "2026-12-01T10:00:00.000Z",
    });
    expect(JSON.stringify(body["cancellation"])).not.toContain("staff-op");
  });

  it("the page still opens when this cannot be read, and offers no cancellation", async () => {
    await start();
    vi.spyOn(InMemoryOrderCancellationRepository.prototype, "findByOrder").mockRejectedValue(
      new Error("database away"),
    );
    const { status, body } = await h.send("GET", `/orders/${orderId}`);
    expect(status).toBe(200);
    expect(body["cancel"]).toEqual({ allowed: false, paid: false, shippedUnpaid: false });
  });
});
