import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import type { InventoryController } from "@platform/inventory";
import type { Order } from "@platform/orders";
import type { WiredAdmin } from "./composition";
import type { StockCleanupRunner } from "./infrastructure/cross-context/order-stock-cleanup";
import { fulfillmentRoutes } from "./http/fulfillment-routes";
import {
  adminStaff,
  buildOrdersAdmin,
  callRoute,
  HARNESS_TENANT,
  placeTestOrder,
} from "./http/testing/orders-harness";

beforeEach(() => {
  expect.hasAssertions();
});

const WAREHOUSE = "00000000-0000-4000-8000-0000000000e1";
const PRODUCT = "p-1";

const stockOf = (admin: WiredAdmin) =>
  (admin.inventory as unknown as { readonly inventory: InventoryController }).inventory;

async function reservedOrder(admin: WiredAdmin, onHand = 5, reserved = 1): Promise<string> {
  const orderId = await placeTestOrder(admin);
  const received = await stockOf(admin).receive({
    tenantId: HARNESS_TENANT,
    productId: PRODUCT,
    warehouseId: WAREHOUSE,
    quantity: onHand,
  });
  expect(received.status).toBe(200);
  const held = await stockOf(admin).reserve({
    tenantId: HARNESS_TENANT,
    productId: PRODUCT,
    warehouseId: WAREHOUSE,
    quantity: reserved,
    reference: orderId,
  });
  expect(held.status).toBe(201);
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

async function shipByHand(admin: WiredAdmin, orderRef: string): Promise<void> {
  const created = await callRoute(fulfillmentRoutes(admin), "POST", "/fulfillments", {
    body: { orderRef, items: [{ productRef: PRODUCT, quantity: 1 }] },
  });
  expect(created.status).toBe(201);
  const id = (created.body as { fulfillmentOrderId: string }).fulfillmentOrderId;
  const shipped = await callRoute(
    fulfillmentRoutes(admin),
    "POST",
    "/fulfillments/:fulfillmentOrderId/mark-shipped",
    { params: { fulfillmentOrderId: id }, body: {} },
  );
  expect(shipped.status).toBe(200);
}

const cancel = (admin: WiredAdmin, orderId: string) =>
  admin.orders.advanceOrder(adminStaff, {
    tenantId: HARNESS_TENANT,
    orderId,
    toStatus: "cancelled",
  });

/** R7 (synchronous half) through the real in-memory admin graph: the cancellation adapter runs the coordinator. */
describe("wireAdmin — cancellation settles stock through the single-transaction cleanup", () => {
  it("an order cancelled after a manual hand-off keeps the shipped units OUT of the shelf and holds nothing", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await reservedOrder(admin, 5, 1);
    await shipByHand(admin, orderId);
    expect(await levels(admin)).toEqual([{ onHand: 5, reserved: 1, held: 1 }]);

    expect((await cancel(admin, orderId)).status).toBe(200);

    // committed (on hand 5 → 4), and the reservation is gone — NOT released back as if nothing shipped
    expect(await levels(admin)).toEqual([{ onHand: 4, reserved: 0, held: 0 }]);
  });

  it("an order cancelled before anything shipped releases the whole reservation, on hand untouched", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await reservedOrder(admin, 5, 2);

    expect((await cancel(admin, orderId)).status).toBe(200);

    expect(await levels(admin)).toEqual([{ onHand: 5, reserved: 0, held: 0 }]);
  });

  it("cancelling twice settles once: the second cleanup finds nothing to do", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await reservedOrder(admin, 5, 1);
    await shipByHand(admin, orderId);

    await cancel(admin, orderId);
    await cancel(admin, orderId);

    expect(await levels(admin)).toEqual([{ onHand: 4, reserved: 0, held: 0 }]);
  });
});

type Failure = "sync throw" | "rejected promise" | "release refused";

/** A runner that records every call and fails in the given way — nothing reaches Inventory. */
function failingRunner(how: Failure) {
  const calls: { tenantId: string; orderId: string }[] = [];
  const runner: StockCleanupRunner = {
    run: (tenantId, orderId) => {
      calls.push({ tenantId, orderId });
      if (how === "sync throw") throw new Error("cleanup exploded synchronously");
      return Promise.reject(
        new Error(how === "release refused" ? "release refused: store unavailable" : "boom"),
      );
    },
  };
  return { calls, wrap: () => runner };
}

describe("wireAdmin — a failing cleanup never fails the Orders cancellation, and keeps the reservations", () => {
  it.each(["sync throw", "rejected promise", "release refused"] as const)(
    "Orders cancel with a runner that fails as a %s: cancelled, reached with the tenant and order, stock still held",
    async (how) => {
      const failing = failingRunner(how);
      const admin = buildOrdersAdmin({ wrapStockCleanupRunner: failing.wrap });
      const orderId = await reservedOrder(admin, 5, 1);
      await shipByHand(admin, orderId);

      const cancelled = await cancel(admin, orderId);

      expect(cancelled.status).toBe(200);
      const read = await admin.orders.getOrder(adminStaff, { tenantId: HARNESS_TENANT, orderId });
      expect((read.body as Order).history.map((event) => event.type)).toContain("cancelled");
      expect(failing.calls).toEqual([{ tenantId: HARNESS_TENANT, orderId }]);
      // Nothing was committed or released: the reservation is kept for the durable consumer to settle.
      expect(await levels(admin)).toEqual([{ onHand: 5, reserved: 1, held: 1 }]);
    },
  );

  it("the default (no wrapper) is the real coordinator: the same cancel settles the stock", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await reservedOrder(admin, 5, 1);
    await shipByHand(admin, orderId);

    expect((await cancel(admin, orderId)).status).toBe(200);

    expect(await levels(admin)).toEqual([{ onHand: 4, reserved: 0, held: 0 }]);
  });
});

describe("wireAdmin — both cancellation constructions receive the cleanup runner", () => {
  it("the Orders cancel and the Checkout lost-race cancel are built over the runner, never the old reads", () => {
    const source = readFileSync(new URL("./composition.ts", import.meta.url), "utf8");

    expect(source.match(/new OrdersStockReleaseAdapter\(lazyStockCleanupRunner\)/g)).toHaveLength(
      2,
    );
    expect(source).not.toMatch(
      /new OrdersStockReleaseAdapter\(\s*(lazyOrdersController|orders\.orders)/,
    );
  });
});
