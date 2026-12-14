import { beforeEach, describe, expect, it } from "vitest";
import type { FulfillmentNotificationPort } from "@platform/fulfillment";
import type { WiredAdmin } from "../composition";
import { fulfillmentRoutes } from "./fulfillment-routes";
import { buildOrdersAdmin, callRoute, placeTestOrderWithLines } from "./testing/orders-harness";

/**
 * Wave 3b-1b-2 T2-C — through the REAL graph (real Orders, real Fulfillment lifecycle, real routes), the
 * customer mail port is called once per manual dispatch with THAT fulfilment's own items: a 2-of-5 and a
 * 3-of-5 dispatch are two distinct, correct notifications (the adapter turns them into two mails; its own
 * suite and the notifier suite pin the rest).
 */
beforeEach(() => {
  expect.hasAssertions();
});

const calls: unknown[][] = [];
const notifications: FulfillmentNotificationPort = {
  notify: (...args) => {
    calls.push(args);
    return Promise.resolve();
  },
};
const shippedMails = () => calls.filter((call) => call[1] === "shipment_dispatched");

const create = async (admin: WiredAdmin, orderRef: string, quantity: number, ref: string) => {
  const response = await callRoute(fulfillmentRoutes(admin), "POST", "/fulfillments", {
    body: { orderRef, items: [{ productRef: "p-1", quantity, orderItemRef: ref }] },
  });
  expect(response.status).toBe(201);
  return (response.body as { fulfillmentOrderId: string }).fulfillmentOrderId;
};
const markShipped = (admin: WiredAdmin, fulfillmentOrderId: string) =>
  callRoute(fulfillmentRoutes(admin), "POST", "/fulfillments/:fulfillmentOrderId/mark-shipped", {
    params: { fulfillmentOrderId },
    body: { carrierName: "Local Courier", trackingNumber: `TRK-${fulfillmentOrderId.slice(-2)}` },
  });

describe("manual partial dispatches notify the customer with their own items", () => {
  it("2-of-5 then 3-of-5: two notifications, each carrying only its fulfilment's quantity and line ref", async () => {
    calls.length = 0;
    const admin = buildOrdersAdmin({
      fulfillmentNotifications: notifications,
      partialFulfillmentEnabled: true,
    });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-1", quantity: 5 },
    ]);
    const ref = lineRefs[0] as string;
    const first = await create(admin, orderId, 2, ref);
    const second = await create(admin, orderId, 3, ref);

    expect((await markShipped(admin, first)).status).toBe(200);
    expect(shippedMails()).toHaveLength(1);
    expect((await markShipped(admin, second)).status).toBe(200);

    const mails = shippedMails();
    expect(mails).toHaveLength(2);
    expect(
      mails.map((call) => (call[3] as { fulfillmentOrderId: string }).fulfillmentOrderId),
    ).toEqual([first, second]);
    expect(mails.map((call) => (call[3] as { items: unknown }).items)).toEqual([
      [{ productRef: "p-1", quantity: 2, orderItemRef: ref }],
      [{ productRef: "p-1", quantity: 3, orderItemRef: ref }],
    ]);
  });

  it("a refused dispatch (replay of an already shipped fulfilment) notifies nothing more", async () => {
    calls.length = 0;
    const admin = buildOrdersAdmin({
      fulfillmentNotifications: notifications,
      partialFulfillmentEnabled: true,
    });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-1", quantity: 5 },
    ]);
    const first = await create(admin, orderId, 2, lineRefs[0] as string);
    await markShipped(admin, first);
    const before = shippedMails().length;

    await markShipped(admin, first);

    expect(shippedMails()).toHaveLength(before);
  });
});
