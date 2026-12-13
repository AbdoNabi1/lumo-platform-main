import { beforeEach, describe, expect, it } from "vitest";
import type { FulfillmentOrder } from "@platform/fulfillment";
import type { InventoryController } from "@platform/inventory";
import type { WiredAdmin } from "./composition";
import { fulfillmentRoutes } from "./http/fulfillment-routes";
import {
  adminStaff,
  buildOrdersAdmin,
  callRoute,
  HARNESS_TENANT,
  placeTestOrderWithLines,
} from "./http/testing/orders-harness";

beforeEach(() => {
  expect.hasAssertions();
});

/**
 * Wave 3b-1b-2 / T2-B (R9 + R11/R12) — order cancellation over EVERY fulfilment, through the real in-memory admin
 * graph: Orders' cancel → `OrdersFulfillmentCancelAdapter` (`listByOrder`) → Fulfillment, and the stock cleanup
 * (commit proven dispatches first, then release the unshipped remainder). In-memory twin of the gated
 * `inventory-shipment-commit.consumers.integration.test.ts` cases (28)-(30).
 */
const WAREHOUSE = "00000000-0000-4000-8000-0000000000e1";
const PRODUCT = "p-1";

const stockOf = (admin: WiredAdmin) =>
  (admin.inventory as unknown as { readonly inventory: InventoryController }).inventory;

/** An order of 5 units of one line, 5 on the shelf plus 5 spare, all 5 reserved for it. */
async function orderOfFive(admin: WiredAdmin): Promise<string> {
  const { orderId } = await placeTestOrderWithLines(admin, [{ productId: PRODUCT, quantity: 5 }]);
  expect(
    (
      await stockOf(admin).receive({
        tenantId: HARNESS_TENANT,
        productId: PRODUCT,
        warehouseId: WAREHOUSE,
        quantity: 10,
      })
    ).status,
  ).toBe(200);
  expect(
    (
      await stockOf(admin).reserve({
        tenantId: HARNESS_TENANT,
        productId: PRODUCT,
        warehouseId: WAREHOUSE,
        quantity: 5,
        reference: orderId,
      })
    ).status,
  ).toBe(201);
  return orderId;
}

async function levels(admin: WiredAdmin) {
  const response = await stockOf(admin).listByProduct({
    tenantId: HARNESS_TENANT,
    productId: PRODUCT,
  });
  expect(response.status).toBe(200);
  const rows = response.body as readonly {
    stockLevel: { onHand: number; reserved: number };
    reservations: readonly unknown[];
  }[];
  return rows.map((row) => ({
    onHand: row.stockLevel.onHand,
    reserved: row.stockLevel.reserved,
    held: row.reservations.length,
  }));
}

async function createPartial(admin: WiredAdmin, orderRef: string, quantity: number) {
  const created = await callRoute(fulfillmentRoutes(admin), "POST", "/fulfillments", {
    body: { orderRef, items: [{ productRef: PRODUCT, quantity }] },
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return (created.body as { fulfillmentOrderId: string }).fulfillmentOrderId;
}

async function markShipped(admin: WiredAdmin, id: string) {
  const shipped = await callRoute(
    fulfillmentRoutes(admin),
    "POST",
    "/fulfillments/:fulfillmentOrderId/mark-shipped",
    { params: { fulfillmentOrderId: id }, body: {} },
  );
  expect(shipped.status).toBe(200);
}

const statusesOf = async (admin: WiredAdmin, orderRef: string) => {
  const list = await admin.fulfillment.listByOrder(adminStaff, {
    tenantId: HARNESS_TENANT,
    orderRef,
  });
  expect(list.status).toBe(200);
  return (list.body as readonly FulfillmentOrder[]).map((row) => row.status.value);
};

const cancel = (admin: WiredAdmin, orderId: string) =>
  admin.orders.advanceOrder(adminStaff, {
    tenantId: HARNESS_TENANT,
    orderId,
    toStatus: "cancelled",
  });

describe("order cancellation reaches EVERY fulfilment of the order", () => {
  it("two created partials are BOTH cancelled, and the whole reservation is released", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const orderId = await orderOfFive(admin);
    await createPartial(admin, orderId, 2);
    await createPartial(admin, orderId, 3);
    expect(await statusesOf(admin, orderId)).toEqual(["created", "created"]);

    expect((await cancel(admin, orderId)).status).toBe(200);

    expect(await statusesOf(admin, orderId)).toEqual(["cancelled", "cancelled"]);
    expect(await levels(admin)).toEqual([{ onHand: 10, reserved: 0, held: 0 }]);
  });

  it("2-of-5 dispatched + 3-of-5 created: only the created one is cancelled; the cleanup commits the 2 shipped units and releases exactly the remaining 3", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const orderId = await orderOfFive(admin);
    const first = await createPartial(admin, orderId, 2);
    await markShipped(admin, first);
    await createPartial(admin, orderId, 3);

    expect((await cancel(admin, orderId)).status).toBe(200);

    expect(await statusesOf(admin, orderId)).toEqual(["shipment_dispatched", "cancelled"]);
    // 10 on hand − 2 shipped = 8; the other 3 reserved units are released, not decremented.
    expect(await levels(admin)).toEqual([{ onHand: 8, reserved: 0, held: 0 }]);
  });

  it("cancelling again changes nothing (no second decrement, no second release)", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const orderId = await orderOfFive(admin);
    await markShipped(admin, await createPartial(admin, orderId, 2));
    await createPartial(admin, orderId, 3);

    await cancel(admin, orderId);
    await cancel(admin, orderId);

    expect(await levels(admin)).toEqual([{ onHand: 8, reserved: 0, held: 0 }]);
    expect(await statusesOf(admin, orderId)).toEqual(["shipment_dispatched", "cancelled"]);
  });

  it("2-of-5 then 3-of-5 both dispatched, then a cancel: nothing left to cancel or release, on hand 5", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const orderId = await orderOfFive(admin);
    await markShipped(admin, await createPartial(admin, orderId, 2));
    await markShipped(admin, await createPartial(admin, orderId, 3));

    await cancel(admin, orderId);

    expect(await statusesOf(admin, orderId)).toEqual([
      "shipment_dispatched",
      "shipment_dispatched",
    ]);
    expect(await levels(admin)).toEqual([{ onHand: 5, reserved: 0, held: 0 }]);
  });
});
