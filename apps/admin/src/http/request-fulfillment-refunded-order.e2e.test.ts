import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InventoryPort, ShippingPort } from "@platform/orders";
import type { WiredAdmin } from "../composition";
import { adminRoutes } from "./admin-routes";
import {
  adminStaff,
  buildOrdersAdmin,
  callRoute,
  HARNESS_TENANT,
  placeReadyOrder,
  recordTestRefund,
  viewerStaff,
} from "./testing/orders-harness";

beforeEach(() => {
  expect.hasAssertions();
});
afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * BC-I1: the lifecycle entries that START fulfilment (`POST /orders/:orderId/request-fulfillment`,
 * `POST /orders/:orderId/advance` to `fulfillment_requested`) refuse a fully refunded order exactly like
 * `POST /fulfillments`, before any Inventory/Shipping call. The two ports are recording fakes.
 */
interface Ports {
  readonly reservations: string[];
  readonly shipments: string[];
  readonly inventoryPort: InventoryPort;
  readonly shippingPort: ShippingPort;
}

function recordingPorts(): Ports {
  const reservations: string[] = [];
  const shipments: string[] = [];
  return {
    reservations,
    shipments,
    inventoryPort: {
      requestReservation: (orderId) => {
        reservations.push(orderId);
        return Promise.resolve({ reservationRef: `res-${orderId}` });
      },
    },
    shippingPort: {
      requestShipment: (orderId) => {
        shipments.push(orderId);
        return Promise.resolve({ shipmentRef: `ship-${orderId}` });
      },
    },
  };
}

function setup(): { admin: WiredAdmin; ports: Ports } {
  const ports = recordingPorts();
  const admin = buildOrdersAdmin({
    inventoryPort: ports.inventoryPort,
    shippingPort: ports.shippingPort,
  });
  return { admin, ports };
}

const request = (admin: WiredAdmin, orderId: string, principal = adminStaff) =>
  callRoute(
    adminRoutes(admin),
    "POST",
    "/orders/:orderId/request-fulfillment",
    { params: { orderId } },
    principal,
  );

const advanceToRequested = (admin: WiredAdmin, orderId: string) =>
  callRoute(adminRoutes(admin), "POST", "/orders/:orderId/advance", {
    params: { orderId },
    body: { toStatus: "fulfillment_requested" },
  });

async function statusOf(admin: WiredAdmin, orderId: string): Promise<string> {
  const response = await admin.orders.getOrder(adminStaff, { tenantId: HARNESS_TENANT, orderId });
  return (response.body as { status: string }).status;
}

const expectNoOutboundCalls = (ports: Ports): void => {
  expect(ports.reservations).toEqual([]);
  expect(ports.shipments).toEqual([]);
};

describe("POST /orders/:orderId/request-fulfillment for a refunded order", () => {
  it("refuses a fully refunded order that kept ready_for_fulfillment: 409, no reservation, no shipment", async () => {
    const { admin, ports } = setup();
    const orderId = await placeReadyOrder(admin);
    await recordTestRefund(admin, orderId, 400);
    await recordTestRefund(admin, orderId, 600);

    const response = await request(admin, orderId);

    expect(response).toEqual({
      status: 409,
      body: { message: expect.any(String), code: "PAYMENT_REFUNDED" },
    });
    expectNoOutboundCalls(ports);
    expect(await statusOf(admin, orderId)).toBe("ready_for_fulfillment");
  });

  it("refuses a stale old-web submission: the button was rendered before the refund landed", async () => {
    const { admin, ports } = setup();
    const orderId = await placeReadyOrder(admin);
    // The page the merchant has open: the order was ready and unrefunded when it rendered.
    expect(await statusOf(admin, orderId)).toBe("ready_for_fulfillment");
    await recordTestRefund(admin, orderId, 1000);

    const submitted = await request(admin, orderId);

    expect(submitted.status).toBe(409);
    expect((submitted.body as { code: string }).code).toBe("PAYMENT_REFUNDED");
    expectNoOutboundCalls(ports);
  });

  it("keeps the behaviour for a partially refunded ready order", async () => {
    const { admin, ports } = setup();
    const orderId = await placeReadyOrder(admin);
    await recordTestRefund(admin, orderId, 250);

    const response = await request(admin, orderId);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ orderId, status: "fulfillment_requested" });
    expect(ports.reservations).toEqual([orderId]);
    expect(ports.shipments).toEqual([orderId]);
  });

  it("keeps the behaviour for a ready order with no refund", async () => {
    const { admin, ports } = setup();
    const orderId = await placeReadyOrder(admin);

    const response = await request(admin, orderId);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ orderId, status: "fulfillment_requested" });
    expect(ports.reservations).toEqual([orderId]);
    expect(ports.shipments).toEqual([orderId]);
  });

  it("keeps the idempotent answer of an already requested order, even once it is fully refunded", async () => {
    const { admin, ports } = setup();
    const orderId = await placeReadyOrder(admin);
    expect((await request(admin, orderId)).status).toBe(200);
    await recordTestRefund(admin, orderId, 1000);

    const again = await request(admin, orderId);

    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ orderId, status: "fulfillment_requested" });
    expect(ports.reservations).toEqual([orderId]);
    expect(ports.shipments).toEqual([orderId]);
  });

  it("answers 403 to a viewer (authorization first) and 404 to another shop's or a missing order", async () => {
    const { admin, ports } = setup();
    const orderId = await placeReadyOrder(admin);
    await recordTestRefund(admin, orderId, 1000);

    expect((await request(admin, orderId, viewerStaff)).status).toBe(403);
    const theirs = await callRoute(
      adminRoutes(admin),
      "POST",
      "/orders/:orderId/request-fulfillment",
      { params: { orderId } },
      { ...adminStaff, tenantId: "shop-b" },
    );
    expect(theirs.status).toBe(404);
    expect((await request(admin, "00000000-0000-7000-8000-0000000000ff")).status).toBe(404);
    expectNoOutboundCalls(ports);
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
  ] as const)("answers a generic 503 and calls no port when %s", async (_name, method, answer) => {
    const { admin, ports } = setup();
    const orderId = await placeReadyOrder(admin);
    vi.spyOn(admin.orders, method).mockImplementation(answer);

    const response = await request(admin, orderId);

    expect(response.status).toBe(503);
    expect(JSON.stringify(response.body)).not.toContain("hunter2");
    expectNoOutboundCalls(ports);
  });
});

describe("POST /orders/:orderId/advance to fulfillment_requested for a refunded order", () => {
  it("refuses a fully refunded ready order and leaves its status alone", async () => {
    const { admin, ports } = setup();
    const orderId = await placeReadyOrder(admin);
    await recordTestRefund(admin, orderId, 1000);

    const response = await advanceToRequested(admin, orderId);

    expect(response.status).toBe(409);
    expect((response.body as { code: string }).code).toBe("PAYMENT_REFUNDED");
    expect(await statusOf(admin, orderId)).toBe("ready_for_fulfillment");
    expectNoOutboundCalls(ports);
  });

  it("keeps the behaviour for a partially refunded ready order", async () => {
    const { admin } = setup();
    const orderId = await placeReadyOrder(admin);
    await recordTestRefund(admin, orderId, 250);

    expect((await advanceToRequested(admin, orderId)).status).toBe(200);
    expect(await statusOf(admin, orderId)).toBe("fulfillment_requested");
  });

  it("answers a generic 503 and changes nothing when the money record cannot be read", async () => {
    const { admin } = setup();
    const orderId = await placeReadyOrder(admin);
    vi.spyOn(admin.orders, "refundTotalsOf").mockRejectedValue(new Error("db password hunter2"));

    const response = await advanceToRequested(admin, orderId);

    expect(response.status).toBe(503);
    expect(JSON.stringify(response.body)).not.toContain("hunter2");
    vi.restoreAllMocks();
    expect(await statusOf(admin, orderId)).toBe("ready_for_fulfillment");
  });
});
