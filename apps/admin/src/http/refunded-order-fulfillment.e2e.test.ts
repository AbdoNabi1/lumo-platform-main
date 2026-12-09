import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WiredAdmin } from "../composition";
import { fulfillmentRoutes } from "./fulfillment-routes";
import {
  adminStaff,
  buildOrdersAdmin,
  callRoute,
  HARNESS_TENANT,
  placeTestOrder,
  recordTestRefund,
  viewerStaff,
} from "./testing/orders-harness";

beforeEach(() => {
  expect.hasAssertions();
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** R12: POST /fulfillments refuses a fully refunded order, whatever its lifecycle status says. */
async function paidOrder(admin: WiredAdmin): Promise<string> {
  const orderId = await placeTestOrder(admin);
  const paid = await admin.orders.markOrderPaid(adminStaff, {
    tenantId: HARNESS_TENANT,
    orderId,
    paymentRef: "pay-1",
  });
  expect(paid.status).toBe(200);
  return orderId;
}

const create = (admin: WiredAdmin, orderRef: string, principal = adminStaff) =>
  callRoute(
    fulfillmentRoutes(admin),
    "POST",
    "/fulfillments",
    { body: { orderRef, items: [{ productRef: "p-1", quantity: 1 }] } },
    principal,
  );

async function fulfillmentOf(admin: WiredAdmin, orderRef: string) {
  return admin.fulfillment.getByOrder(adminStaff, { tenantId: HARNESS_TENANT, orderRef });
}

describe("POST /fulfillments for a refunded order", () => {
  it("refuses an order whose records cover the total (lifecycle still paid) and creates nothing", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await paidOrder(admin);
    await recordTestRefund(admin, orderId, 400);
    await recordTestRefund(admin, orderId, 600);

    const response = await create(admin, orderId);

    expect(response).toEqual({
      status: 409,
      body: { message: expect.any(String), code: "PAYMENT_REFUNDED" },
    });
    expect((await fulfillmentOf(admin, orderId)).status).toBe(404);
  });

  it("refuses a created-only order that records fully cover (money received before the paid event)", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await placeTestOrder(admin);
    await recordTestRefund(admin, orderId, 1000);
    expect((await create(admin, orderId)).status).toBe(409);
    expect((await fulfillmentOf(admin, orderId)).status).toBe(404);
  });

  it("keeps the existing create behaviour for a partially refunded order", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await paidOrder(admin);
    await recordTestRefund(admin, orderId, 250);

    expect((await create(admin, orderId)).status).toBe(201);
    expect((await fulfillmentOf(admin, orderId)).status).toBe(200);
  });

  it("keeps the existing create behaviour for an order with no refund", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await placeTestOrder(admin);
    expect((await create(admin, orderId)).status).toBe(201);
  });

  it("refuses a legacy order that ended with the terminal refunded event", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await paidOrder(admin);
    const refunded = await admin.orders.refundOrder(adminStaff, {
      tenantId: HARNESS_TENANT,
      orderId,
    });
    expect(refunded.status).toBe(200);
    const response = await create(admin, orderId);
    expect(response.status).toBe(409);
    expect((response.body as { code: string }).code).toBe("PAYMENT_REFUNDED");
    expect((await fulfillmentOf(admin, orderId)).status).toBe(404);
  });

  it("does not create for another shop's order or an order that does not exist", async () => {
    const admin = buildOrdersAdmin();
    const theirs = await placeTestOrder(admin, "shop-b");
    const theirsResponse = await create(admin, theirs);
    const missing = await create(admin, "00000000-0000-7000-8000-0000000000ff");
    expect(theirsResponse.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(
      (await admin.fulfillment.getByOrder(adminStaff, { tenantId: "shop-b", orderRef: theirs }))
        .status,
    ).toBe(404);
  });

  it.each([
    ["the order read rejects", "getOrder", () => Promise.reject(new Error("db password hunter2"))],
    [
      "the order read answers non-200",
      "getOrder",
      () => Promise.resolve({ status: 500, body: { message: "db password hunter2" } }),
    ],
    [
      "the sums read rejects",
      "refundTotalsOf",
      () => Promise.reject(new Error("db password hunter2")),
    ],
    [
      "the sums read answers non-200",
      "refundTotalsOf",
      () => Promise.resolve({ status: 500, body: { message: "db password hunter2" } }),
    ],
  ] as const)(
    "creates nothing and answers a generic 503 when %s",
    async (_name, method, answer) => {
      const admin = buildOrdersAdmin();
      const orderId = await paidOrder(admin);
      vi.spyOn(admin.orders, method).mockImplementation(answer);
      const created = vi.spyOn(admin.fulfillment, "create");

      const response = await create(admin, orderId);

      expect(response.status).toBe(503);
      expect(JSON.stringify(response.body)).not.toContain("hunter2");
      expect(created).not.toHaveBeenCalled();
    },
  );

  it("a viewer (real role table) cannot create a fulfillment for an unrefunded order", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await placeTestOrder(admin);
    const response = await create(admin, orderId, viewerStaff);
    expect(response.status).toBe(403);
    expect((await fulfillmentOf(admin, orderId)).status).toBe(404);
  });
});
