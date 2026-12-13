import { beforeEach, describe, expect, it } from "vitest";
import type { WiredAdmin } from "../composition";
import { adminRoutes } from "./admin-routes";
import { fulfillmentRoutes, type FulfillmentDetailDto } from "./fulfillment-routes";
import { BULK_RUNNERS } from "./order-bulk-actions";
import { salesAnalyticsRoutes } from "./sales-analytics-routes";
import {
  adminStaff,
  buildOrdersAdmin,
  callRoute,
  HARNESS_NOW,
  HARNESS_TENANT,
  placeTestOrder,
} from "./testing/orders-harness";

/**
 * Wave 3b-1b R5 / C3 §6 on the REAL in-memory composition: a manual "Mark as shipped" with NO tracking
 * number, which later fails delivery or is returned and is then closed, must stay FULFILLED everywhere
 * the status is read — the fulfilment detail, the order detail and list, the Unfulfilled filter, the
 * bulk "Fulfill items" eligibility and the Home card's orders-to-fulfill count. A fulfilment that was
 * cancelled and closed without ever dispatching stays UNFULFILLED. Every transition runs through the
 * real routes and use cases; nothing here is a reconstituted fact.
 */
beforeEach(() => {
  expect.hasAssertions();
});

const transition = (admin: WiredAdmin, fulfillmentOrderId: string, toStatus: string) =>
  callRoute(fulfillmentRoutes(admin), "POST", "/fulfillments/:fulfillmentOrderId/transitions", {
    params: { fulfillmentOrderId },
    body: { toStatus },
  });

async function openFulfillment(admin: WiredAdmin, orderRef: string): Promise<string> {
  const created = await callRoute(fulfillmentRoutes(admin), "POST", "/fulfillments", {
    body: { orderRef, items: [{ productRef: "p-1", quantity: 1 }] },
  });
  expect(created.status).toBe(201);
  return (created.body as { fulfillmentOrderId: string }).fulfillmentOrderId;
}

async function walk(admin: WiredAdmin, fulfillmentOrderId: string, steps: readonly string[]) {
  for (const toStatus of steps) {
    const response = await transition(admin, fulfillmentOrderId, toStatus);
    expect(`${toStatus}:${response.status}`).toBe(`${toStatus}:200`);
  }
}

interface ListBody {
  readonly items: readonly { readonly id: string; readonly fulfillmentStatus: string }[];
}

async function observe(admin: WiredAdmin, orderId: string) {
  const adminApi = adminRoutes(admin);
  const detail = await callRoute(fulfillmentRoutes(admin), "GET", "/orders/:orderId/fulfillment", {
    params: { orderId },
  });
  const orderDetail = await callRoute(adminApi, "GET", "/orders/:orderId", {
    params: { orderId },
  });
  const all = await callRoute(adminApi, "GET", "/orders", { query: {} });
  const unfulfilled = await callRoute(adminApi, "GET", "/orders", {
    query: { fulfillment: "unfulfilled" },
  });
  const card = await callRoute(
    salesAnalyticsRoutes(admin, { now: () => HARNESS_NOW }),
    "GET",
    "/analytics/sales",
    { query: { range: "today" } },
  );
  const bulk = await BULK_RUNNERS.fulfill({
    admin,
    principal: adminStaff,
    tenantId: HARNESS_TENANT,
    orderIds: [orderId],
  });
  return {
    fulfillmentStatus: (detail.body as FulfillmentDetailDto).status,
    orderDetailStatus: (orderDetail.body as { fulfillmentStatus: string }).fulfillmentStatus,
    listStatus: (all.body as ListBody).items.find((item) => item.id === orderId)?.fulfillmentStatus,
    unfulfilledIds: (unfulfilled.body as ListBody).items.map((item) => item.id),
    ordersToFulfill: (card.body as { current: { ordersToFulfill: number } }).current
      .ordersToFulfill,
    bulk,
  };
}

describe("a manual dispatch with no tracking that is later closed stays fulfilled", () => {
  it.each([
    ["delivery_failed", ["in_transit", "delivery_failed", "closed"]],
    ["returned", ["in_transit", "returned", "closed"]],
  ] as const)(
    "…through %s -> closed: detail, list, Unfulfilled filter, bulk eligibility and the card agree",
    async (_name, steps) => {
      const admin = buildOrdersAdmin();
      const waiting = await placeTestOrder(admin); // never fulfilled: the witness that the filters work
      const shippedOrder = await placeTestOrder(admin);
      const id = await openFulfillment(admin, shippedOrder);
      const marked = await callRoute(
        fulfillmentRoutes(admin),
        "POST",
        "/fulfillments/:fulfillmentOrderId/mark-shipped",
        { params: { fulfillmentOrderId: id }, body: {} },
      );
      expect(marked.status).toBe(200);
      await walk(admin, id, steps);

      const seen = await observe(admin, shippedOrder);

      // The persisted facts: closed, dispatch marker set, and genuinely no tracking number.
      const detail = await callRoute(
        fulfillmentRoutes(admin),
        "GET",
        "/orders/:orderId/fulfillment",
        { params: { orderId: shippedOrder } },
      );
      expect(detail.body).toMatchObject({
        status: "closed",
        trackingNumber: null,
        dispatchedAt: expect.any(String),
      });
      expect(seen.fulfillmentStatus).toBe("closed");
      expect(seen.orderDetailStatus).toBe("fulfilled");
      expect(seen.listStatus).toBe("fulfilled");
      expect(seen.unfulfilledIds).toEqual([waiting]);
      expect(seen.ordersToFulfill).toBe(1);
      expect(seen.bulk).toEqual({
        ok: true,
        results: [{ orderId: shippedOrder, outcome: "skipped", reason: "nothing_remaining" }],
      });
    },
  );

  it("control: a fulfilment cancelled and closed without ever dispatching stays unfulfilled", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await placeTestOrder(admin);
    const id = await openFulfillment(admin, orderId);
    await walk(admin, id, ["cancelled", "closed"]);

    const seen = await observe(admin, orderId);

    expect(seen.fulfillmentStatus).toBe("closed");
    expect(seen.orderDetailStatus).toBe("unfulfilled");
    expect(seen.listStatus).toBe("unfulfilled");
    expect(seen.unfulfilledIds).toEqual([orderId]);
    expect(seen.ordersToFulfill).toBe(1);
    // Released (never dispatched) work frees its units again: bulk Fulfill opens a fulfilment for them.
    expect(seen.bulk).toEqual({ ok: true, results: [{ orderId, outcome: "ok" }] });
  });
});
