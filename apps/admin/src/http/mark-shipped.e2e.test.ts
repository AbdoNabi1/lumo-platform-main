import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Principal } from "@platform/contracts";
import type { FulfillmentNotificationPort } from "@platform/fulfillment";
import type { WiredAdmin } from "../composition";
import { fulfillmentRoutes, type FulfillmentDetailDto } from "./fulfillment-routes";
import {
  adminStaff,
  buildOrdersAdmin,
  callRoute,
  HARNESS_TENANT,
  operatorStaff,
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

const mails: unknown[][] = [];
const notifications: FulfillmentNotificationPort = {
  notify: (...args) => {
    mails.push(args);
    return Promise.resolve();
  },
};

/** The "your order shipped" mails only — a cancellation also passes through the same notifier port. */
const shippedMails = () => mails.filter((call) => call[1] === "shipment_dispatched");

function build(): WiredAdmin {
  mails.length = 0;
  return buildOrdersAdmin({ fulfillmentNotifications: notifications });
}

async function paidOrder(admin: WiredAdmin, tenantId = HARNESS_TENANT): Promise<string> {
  const orderId = await placeTestOrder(admin, tenantId);
  const paid = await admin.orders.markOrderPaid(adminStaff, {
    tenantId,
    orderId,
    paymentRef: "p-1",
  });
  expect(paid.status).toBe(200);
  return orderId;
}

async function openFulfillment(admin: WiredAdmin, orderRef: string): Promise<string> {
  const created = await callRoute(fulfillmentRoutes(admin), "POST", "/fulfillments", {
    body: { orderRef, items: [{ productRef: "p-1", quantity: 1 }] },
  });
  expect(created.status).toBe(201);
  return (created.body as { fulfillmentOrderId: string }).fulfillmentOrderId;
}

const markShipped = (
  admin: WiredAdmin,
  fulfillmentOrderId: string,
  body: object = {},
  principal: Principal = adminStaff,
) =>
  callRoute(
    fulfillmentRoutes(admin),
    "POST",
    "/fulfillments/:fulfillmentOrderId/mark-shipped",
    { params: { fulfillmentOrderId }, body },
    principal,
  );

const transition = (
  admin: WiredAdmin,
  fulfillmentOrderId: string,
  toStatus: string,
  principal: Principal = adminStaff,
) =>
  callRoute(
    fulfillmentRoutes(admin),
    "POST",
    "/fulfillments/:fulfillmentOrderId/transitions",
    { params: { fulfillmentOrderId }, body: { toStatus } },
    principal,
  );

async function detailOf(admin: WiredAdmin, orderId: string): Promise<FulfillmentDetailDto> {
  const response = await callRoute(
    fulfillmentRoutes(admin),
    "GET",
    "/orders/:orderId/fulfillment",
    {
      params: { orderId },
    },
  );
  expect(response.status).toBe(200);
  return response.body as FulfillmentDetailDto;
}

describe("POST /fulfillments/:id/mark-shipped", () => {
  it("hands the parcel over by hand: dispatched, the merchant's own facts, no carrier shipment id", async () => {
    const admin = build();
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);

    const response = await markShipped(admin, id, {
      carrierName: "Local Courier",
      trackingNumber: "TRK-1",
      trackingUrl: "https://track.example/TRK-1",
    });

    expect(response).toEqual({
      status: 200,
      body: { fulfillmentOrderId: id, status: "shipment_dispatched" },
    });
    expect(await detailOf(admin, orderId)).toMatchObject({
      status: "shipment_dispatched",
      carrier: "Local Courier",
      carrierShipmentId: null,
      trackingNumber: "TRK-1",
      trackingUrl: "https://track.example/TRK-1",
      dispatchedAt: expect.any(String),
    });
  });

  it("works with an empty body and invents nothing", async () => {
    const admin = build();
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);

    expect((await markShipped(admin, id)).status).toBe(200);

    expect(await detailOf(admin, orderId)).toMatchObject({
      carrier: null,
      carrierShipmentId: null,
      trackingNumber: null,
      trackingUrl: null,
    });
  });

  it("sends the customer mail exactly once, and a replay is refused without a second mail", async () => {
    const admin = build();
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);

    await markShipped(admin, id, { trackingNumber: "TRK-1" });
    const replay = await markShipped(admin, id, { trackingNumber: "TRK-1" });

    expect(replay.status).toBe(409);
    expect(replay.body).toMatchObject({ code: "ALREADY_SHIPPED" });
    expect(shippedMails()).toHaveLength(1);
    expect(shippedMails()[0]?.[3]).toMatchObject({
      fulfillmentOrderId: id,
      trackingNumber: "TRK-1",
    });
  });

  it.each([
    ["admin", adminStaff, 200],
    ["operator", operatorStaff, 200],
    ["viewer", viewerStaff, 403],
    [
      "a non-staff principal",
      { id: "c-1", kind: "customer", roles: [], tenantId: HARNESS_TENANT } as Principal,
      403,
    ],
  ])("permission: %s → %i", async (_name, principal, expected) => {
    const admin = build();
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);

    const response = await markShipped(admin, id, {}, principal);

    expect(response.status).toBe(expected);
    if (expected === 403) expect((await detailOf(admin, orderId)).status).toBe("created");
  });

  it("another tenant's fulfilment is a 404 for a foreign principal, and an unknown id is the same 404", async () => {
    const admin = build();
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);
    const stranger = { ...adminStaff, tenantId: "shop-b" } as Principal;

    const foreign = await markShipped(admin, id, {}, stranger);
    const unknown = await markShipped(admin, "00000000-0000-4000-8000-0000000000ff");

    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect((await detailOf(admin, orderId)).status).toBe("created");
  });

  it("uses the PERSISTED order reference: a body naming a refunded order changes nothing", async () => {
    const admin = build();
    const refunded = await paidOrder(admin);
    await recordTestRefund(admin, refunded, 1000);
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);

    const response = await markShipped(admin, id, { orderId: refunded, orderRef: refunded });

    expect(response.status).toBe(200);
  });

  it("refuses a fully refunded order with 409 PAYMENT_REFUNDED and changes nothing", async () => {
    const admin = build();
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);
    await recordTestRefund(admin, orderId, 1000);

    const response = await markShipped(admin, id);

    expect(response).toEqual({
      status: 409,
      body: { message: expect.any(String), code: "PAYMENT_REFUNDED" },
    });
    expect((await detailOf(admin, orderId)).status).toBe("created");
    expect(shippedMails()).toHaveLength(0);
  });

  it("refuses a cancelled order with 409 ORDER_NOT_OPEN", async () => {
    const admin = build();
    const orderId = await placeTestOrder(admin);
    const id = await openFulfillment(admin, orderId);
    const cancelled = await admin.orders.advanceOrder(adminStaff, {
      tenantId: HARNESS_TENANT,
      orderId,
      toStatus: "cancelled",
    });
    expect(cancelled.status).toBe(200);

    const response = await markShipped(admin, id);

    expect(response).toEqual({
      status: 409,
      body: { message: expect.any(String), code: "ORDER_NOT_OPEN" },
    });
    expect((await detailOf(admin, orderId)).status).not.toBe("shipment_dispatched");
    expect(shippedMails()).toHaveLength(0);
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
    "answers a generic 503 and changes nothing when %s",
    async (_name, method, answer) => {
      const admin = build();
      const orderId = await paidOrder(admin);
      const id = await openFulfillment(admin, orderId);
      vi.spyOn(admin.orders, method).mockImplementation(answer);
      const marked = vi.spyOn(admin.fulfillment, "markShipped");

      const response = await markShipped(admin, id);

      expect(response.status).toBe(503);
      expect(JSON.stringify(response.body)).not.toContain("hunter2");
      expect(marked).not.toHaveBeenCalled();
      vi.restoreAllMocks();
      expect((await detailOf(admin, orderId)).status).toBe("created");
    },
  );

  it("a javascript: tracking link is a 422 and nothing is written", async () => {
    const admin = build();
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);

    const response = await markShipped(admin, id, { trackingUrl: "javascript:alert(1)" });

    expect(response.status).toBe(422);
    expect((await detailOf(admin, orderId)).status).toBe("created");
    expect(shippedMails()).toHaveLength(0);
  });

  it("a fulfilment that already went the carrier way is 409 CARRIER_MANAGED, and the label stays", async () => {
    const admin = build();
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);
    // The in-memory graph's own provider attaches a label: reserve → pick → pack → ship.
    await admin.fulfillment.reserve(adminStaff, {
      tenantId: HARNESS_TENANT,
      fulfillmentOrderId: id,
    });
    for (const toStatus of [
      "picking_started",
      "picking_completed",
      "packing_started",
      "packing_completed",
    ] as const) {
      await admin.fulfillment.advance(adminStaff, {
        tenantId: HARNESS_TENANT,
        fulfillmentOrderId: id,
        toStatus,
      });
    }
    const shipped = await admin.fulfillment.ship(adminStaff, {
      tenantId: HARNESS_TENANT,
      fulfillmentOrderId: id,
    });
    expect(shipped.status).toBe(200);
    const before = await detailOf(admin, orderId);

    const response = await markShipped(admin, id, { carrierName: "Someone Else" });

    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ code: "CARRIER_MANAGED" });
    expect(await detailOf(admin, orderId)).toEqual(before);
  });
});

describe("the generic /transitions bypass", () => {
  it("a dispatch from a manual start status takes the SAME guard and use case as mark-shipped", async () => {
    const admin = build();
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);

    const response = await transition(admin, id, "shipment_dispatched");

    expect(response).toEqual({
      status: 200,
      body: { fulfillmentOrderId: id, status: "shipment_dispatched" },
    });
    expect((await detailOf(admin, orderId)).dispatchedAt).not.toBeNull();
    expect(shippedMails()).toHaveLength(1);
  });

  it("is blocked for a refunded order and for a cancelled order, exactly like mark-shipped", async () => {
    const admin = build();
    const refundedOrder = await paidOrder(admin);
    const refundedId = await openFulfillment(admin, refundedOrder);
    await recordTestRefund(admin, refundedOrder, 1000);
    const cancelledOrder = await placeTestOrder(admin);
    const cancelledId = await openFulfillment(admin, cancelledOrder);
    // Past `confirmed` the order's cancellation leaves the fulfilment alone (it is already being worked).
    await admin.fulfillment.reserve(adminStaff, {
      tenantId: HARNESS_TENANT,
      fulfillmentOrderId: cancelledId,
    });
    await transition(admin, cancelledId, "picking_started");
    await admin.orders.advanceOrder(adminStaff, {
      tenantId: HARNESS_TENANT,
      orderId: cancelledOrder,
      toStatus: "cancelled",
    });

    const refunded = await transition(admin, refundedId, "shipment_dispatched");
    const cancelled = await transition(admin, cancelledId, "shipment_dispatched");

    expect(refunded.body).toMatchObject({ code: "PAYMENT_REFUNDED" });
    expect(cancelled.body).toMatchObject({ code: "ORDER_NOT_OPEN" });
    expect((await detailOf(admin, refundedOrder)).status).toBe("created");
  });

  it("a viewer cannot dispatch through it, and the dispatch is not retried generically", async () => {
    const admin = build();
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);

    const denied = await transition(admin, id, "shipment_dispatched", viewerStaff);

    expect(denied.status).toBe(403);
    expect((await detailOf(admin, orderId)).status).toBe("created");
  });

  it("a dispatch after the hand-off falls through to the table and is refused", async () => {
    const admin = build();
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);
    await markShipped(admin, id);

    const again = await transition(admin, id, "shipment_dispatched");

    expect(again.status).toBe(409);
    expect(shippedMails()).toHaveLength(1);
  });

  it("the generic call can no longer fabricate a carrier-managed state", async () => {
    const admin = build();
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);
    for (const toStatus of ["picking_started"]) {
      await admin.fulfillment.reserve(adminStaff, {
        tenantId: HARNESS_TENANT,
        fulfillmentOrderId: id,
      });
      await transition(admin, id, toStatus);
    }

    for (const target of ["shipment_created", "tracking_assigned"]) {
      const response = await transition(admin, id, target);
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code: "FULFILLMENT_NOT_SHIPPABLE" });
    }
  });
});

describe("carrier observations are exempt from the order and refund checks", () => {
  it("a carrier `dispatched` webhook still dispatches a refunded order's labelled fulfilment", async () => {
    const admin = build();
    const orderId = await paidOrder(admin);
    const id = await openFulfillment(admin, orderId);
    await admin.fulfillment.reserve(adminStaff, {
      tenantId: HARNESS_TENANT,
      fulfillmentOrderId: id,
    });
    for (const toStatus of [
      "picking_started",
      "picking_completed",
      "packing_started",
      "packing_completed",
    ] as const) {
      await admin.fulfillment.advance(adminStaff, {
        tenantId: HARNESS_TENANT,
        fulfillmentOrderId: id,
        toStatus,
      });
    }
    await admin.fulfillment.ship(adminStaff, { tenantId: HARNESS_TENANT, fulfillmentOrderId: id });
    await recordTestRefund(admin, orderId, 1000);

    const webhook = await admin.fulfillment.recordWebhook(adminStaff, {
      tenantId: HARNESS_TENANT,
      fulfillmentOrderId: id,
      carrier: "offline-carrier",
      eventId: "evt-1",
      kind: "dispatched",
    });

    expect(webhook.status).toBe(200);
    expect(await detailOf(admin, orderId)).toMatchObject({
      status: "shipment_dispatched",
      dispatchedAt: expect.any(String),
    });
  });
});
