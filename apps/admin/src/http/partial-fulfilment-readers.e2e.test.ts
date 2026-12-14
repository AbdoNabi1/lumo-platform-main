import { beforeEach, describe, expect, it } from "vitest";
import type { FulfillmentOrder } from "@platform/fulfillment";
import type { WiredAdmin } from "../composition";
import { adminRoutes } from "./admin-routes";
import { fulfillmentRoutes } from "./fulfillment-routes";
import { BULK_RUNNERS } from "./order-bulk-actions";
import { orderOperationsRoutes } from "./order-operations-routes";
import { salesAnalyticsRoutes } from "./sales-analytics-routes";
import {
  adminStaff,
  buildOrdersAdmin,
  callRoute,
  HARNESS_NOW,
  HARNESS_TENANT,
  placeTestOrderWithLines,
} from "./testing/orders-harness";

/**
 * Wave 3b-1b-2 T2-A — EVERY status reader on the SAME fixtures, through the real in-memory graph (real
 * Orders, real Fulfillment, real routes and use cases; nothing reconstituted but the one legacy item
 * old code wrote). The list, the detail, the export rows, the Unfulfilled tab (and its export view), the
 * Home card and bulk Fulfill must all agree.
 *
 *  F1  control: 5 ordered, nothing opened
 *  F2  the shared two-fulfilment fixture: line A ×5, line B ×2; fulfilment 1 {A×2} dispatched,
 *      fulfilment 2 {A×3, B×2} picking_started
 *  F3  2 shipped of 5 (one fulfilment)
 *  F4  2 allocated, not shipped, of 5
 *  F5  5 allocated, not shipped
 *  F6  legacy: a ref-less shipped item of a product with TWO lines (cannot be attributed)
 *  F7  a failed fulfilment holding all 5 units (a replacement is refused)
 */
beforeEach(() => {
  expect.hasAssertions();
});

interface Seeded {
  readonly admin: WiredAdmin;
  readonly f1: string;
  readonly f2: string;
  readonly f3: string;
  readonly f4: string;
  readonly f5: string;
  readonly f6: string;
  readonly f7: string;
}

const PRODUCT_A = "p-a";
const PRODUCT_B = "p-b";
const PRODUCT_C = "p-c";

async function create(
  admin: WiredAdmin,
  orderRef: string,
  items: readonly { productRef: string; quantity: number; orderItemRef: string }[],
) {
  return callRoute(fulfillmentRoutes(admin), "POST", "/fulfillments", {
    body: { orderRef, items },
  });
}

async function open(
  admin: WiredAdmin,
  orderRef: string,
  items: readonly { productRef: string; quantity: number; orderItemRef: string }[],
): Promise<string> {
  const created = await create(admin, orderRef, items);
  expect(created.status).toBe(201);
  return (created.body as { fulfillmentOrderId: string }).fulfillmentOrderId;
}

const markShipped = (admin: WiredAdmin, fulfillmentOrderId: string) =>
  callRoute(fulfillmentRoutes(admin), "POST", "/fulfillments/:fulfillmentOrderId/mark-shipped", {
    params: { fulfillmentOrderId },
    body: {},
  });

async function walk(admin: WiredAdmin, fulfillmentOrderId: string, steps: readonly string[]) {
  for (const toStatus of steps) {
    const response = await callRoute(
      fulfillmentRoutes(admin),
      "POST",
      "/fulfillments/:fulfillmentOrderId/transitions",
      { params: { fulfillmentOrderId }, body: { toStatus } },
    );
    expect(`${toStatus}:${response.status}`).toBe(`${toStatus}:200`);
  }
}

/** The fulfilment aggregates the real in-memory repository holds (read through the real controller). */
async function fulfilmentsOf(
  admin: WiredAdmin,
  orderId: string,
): Promise<readonly FulfillmentOrder[]> {
  const response = await admin.fulfillment.listByOrder(adminStaff, {
    tenantId: HARNESS_TENANT,
    orderRef: orderId,
  });
  expect(response.status).toBe(200);
  return response.body as readonly FulfillmentOrder[];
}

async function seed(options: { partialFulfillmentEnabled?: boolean } = {}): Promise<Seeded> {
  const admin = buildOrdersAdmin({
    partialFulfillmentEnabled: options.partialFulfillmentEnabled ?? true,
  });

  const f1 = (await placeTestOrderWithLines(admin, [{ productId: PRODUCT_A, quantity: 5 }]))
    .orderId;

  const two = await placeTestOrderWithLines(admin, [
    { productId: PRODUCT_A, quantity: 5, variantRef: "v1" },
    { productId: PRODUCT_B, quantity: 2 },
  ]);
  const [a1, b1] = two.lineRefs as [string, string];
  const first = await open(admin, two.orderId, [
    { productRef: PRODUCT_A, quantity: 2, orderItemRef: a1 },
  ]);
  expect((await markShipped(admin, first)).status).toBe(200);
  const second = await open(admin, two.orderId, [
    { productRef: PRODUCT_A, quantity: 3, orderItemRef: a1 },
    { productRef: PRODUCT_B, quantity: 2, orderItemRef: b1 },
  ]);
  await walk(admin, second, ["reservation_requested", "confirmed", "picking_started"]);

  const three = await placeTestOrderWithLines(admin, [{ productId: PRODUCT_A, quantity: 5 }]);
  const threeFulfilment = await open(admin, three.orderId, [
    { productRef: PRODUCT_A, quantity: 2, orderItemRef: three.lineRefs[0] as string },
  ]);
  expect((await markShipped(admin, threeFulfilment)).status).toBe(200);

  const four = await placeTestOrderWithLines(admin, [{ productId: PRODUCT_A, quantity: 5 }]);
  await open(admin, four.orderId, [
    { productRef: PRODUCT_A, quantity: 2, orderItemRef: four.lineRefs[0] as string },
  ]);

  const five = await placeTestOrderWithLines(admin, [{ productId: PRODUCT_A, quantity: 5 }]);
  await open(admin, five.orderId, [
    { productRef: PRODUCT_A, quantity: 5, orderItemRef: five.lineRefs[0] as string },
  ]);

  const six = await placeTestOrderWithLines(admin, [
    { productId: PRODUCT_C, quantity: 3 },
    { productId: PRODUCT_C, quantity: 2 },
  ]);
  const sixFulfilment = await open(admin, six.orderId, [
    { productRef: PRODUCT_C, quantity: 3, orderItemRef: six.lineRefs[0] as string },
  ]);
  expect((await markShipped(admin, sixFulfilment)).status).toBe(200);
  // What old code wrote: the shipped item carries NO order-line ref (the in-memory aggregate's item is replaced
  // in place by a ref-less one, exactly the shape of a pre-wave-3b-1b row).
  const [legacy] = await fulfilmentsOf(admin, six.orderId);
  const items = legacy?.items as unknown as { productRef: unknown; quantity: number }[];
  expect(legacy?.items[0]?.orderItemRef).toBe(six.lineRefs[0]);
  items[0] = { productRef: items[0]?.productRef, quantity: 3 };
  expect(legacy?.items[0]?.orderItemRef).toBeUndefined();

  const seven = await placeTestOrderWithLines(admin, [{ productId: PRODUCT_A, quantity: 5 }]);
  const sevenFulfilment = await open(admin, seven.orderId, [
    { productRef: PRODUCT_A, quantity: 5, orderItemRef: seven.lineRefs[0] as string },
  ]);
  await walk(admin, sevenFulfilment, ["reservation_requested", "failed"]);

  return {
    admin,
    f1,
    f2: two.orderId,
    f3: three.orderId,
    f4: four.orderId,
    f5: five.orderId,
    f6: six.orderId,
    f7: seven.orderId,
  };
}

interface ListItem {
  readonly id: string;
  readonly fulfillmentStatus: string;
  readonly fulfilledUnits: number | null;
  readonly totalUnits: number;
  readonly fulfillmentWarnings: readonly string[];
}
interface ListBody {
  readonly items: readonly ListItem[];
}

async function listAll(admin: WiredAdmin): Promise<ReadonlyMap<string, ListItem>> {
  const response = await callRoute(adminRoutes(admin), "GET", "/orders", { query: {} });
  expect(response.status).toBe(200);
  return new Map((response.body as ListBody).items.map((item) => [item.id, item]));
}

async function unfulfilledTab(admin: WiredAdmin): Promise<readonly ListItem[]> {
  const response = await callRoute(adminRoutes(admin), "GET", "/orders", {
    query: { view: "unfulfilled" },
  });
  expect(response.status).toBe(200);
  return (response.body as ListBody).items;
}

async function home(admin: WiredAdmin) {
  const response = await callRoute(
    salesAnalyticsRoutes(admin, { now: () => HARNESS_NOW }),
    "GET",
    "/analytics/sales",
    { query: { range: "today" } },
  );
  expect(response.status).toBe(200);
  return (
    response.body as {
      current: { ordersToFulfill: number; ordersToFulfillNeedReview: number };
    }
  ).current;
}

describe("every reader agrees on the shared fixtures (wave 3b-1b-2 T2-A)", () => {
  it("LIST: the aggregate status and the shipped/ordered units of each order", async () => {
    const s = await seed();

    const list = await listAll(s.admin);

    const row = (id: string) => {
      const item = list.get(id);
      return [item?.fulfillmentStatus, item?.fulfilledUnits, item?.totalUnits];
    };
    expect(row(s.f1)).toEqual(["unfulfilled", 0, 5]);
    expect(row(s.f2)).toEqual(["partially_fulfilled", 2, 7]);
    expect(row(s.f3)).toEqual(["partially_fulfilled", 2, 5]);
    expect(row(s.f4)).toEqual(["in_progress", 0, 5]);
    expect(row(s.f5)).toEqual(["in_progress", 0, 5]);
    expect(row(s.f6)).toEqual(["partially_fulfilled", null, 5]);
    expect(row(s.f7)).toEqual(["in_progress", 0, 5]);
    expect(list.get(s.f2)?.fulfillmentWarnings).toEqual([]);
    expect(list.get(s.f6)?.fulfillmentWarnings).toContain("LEGACY_ITEM_AMBIGUOUS");
  });

  it("DETAIL: the same status and units as the list, for every fixture", async () => {
    const s = await seed();
    const list = await listAll(s.admin);

    for (const orderId of [s.f1, s.f2, s.f3, s.f4, s.f5, s.f6, s.f7]) {
      const detail = await callRoute(adminRoutes(s.admin), "GET", "/orders/:orderId", {
        params: { orderId },
      });
      expect(detail.status).toBe(200);
      const body = detail.body as ListItem;
      const item = list.get(orderId);
      expect([orderId, body.fulfillmentStatus, body.fulfilledUnits, body.totalUnits]).toEqual([
        orderId,
        item?.fulfillmentStatus,
        item?.fulfilledUnits,
        item?.totalUnits,
      ]);
      expect(body.fulfillmentWarnings).toEqual(item?.fulfillmentWarnings);
    }
  });

  it("the two-fulfilment fixture F2 keeps BOTH fulfilments in the accounting: line A 5/2/0, line B 2/0/0", async () => {
    const s = await seed();

    const response = await s.admin.orders.allFulfillmentsOfOrders(adminStaff, {
      tenantId: HARNESS_TENANT,
      orderIds: [s.f2],
    });

    expect(response.status).toBe(200);
    const grouped = response.body as ReadonlyMap<string, readonly FulfillmentOrder[]>;
    expect(grouped.get(s.f2)?.map((f) => f.status.value)).toEqual([
      "shipment_dispatched",
      "picking_started",
    ]);
    expect(grouped.get(s.f2)?.map((f) => f.attempts.length)).toEqual([0, 0]);
    expect(
      [
        ...((
          await s.admin.orders.allFulfillmentsOfOrders(adminStaff, {
            tenantId: "other",
            orderIds: [s.f2],
          })
        ).body as Map<string, unknown>),
      ].length,
    ).toBe(0);
  });

  it("UNFULFILLED TAB: exactly the orders with units to allocate (+ blocked legacy), with their REAL status", async () => {
    const s = await seed();

    const tab = await unfulfilledTab(s.admin);

    expect(tab.map((item) => item.id).sort()).toEqual([s.f1, s.f3, s.f4, s.f6].sort());
    const byId = new Map(tab.map((item) => [item.id, item]));
    expect(byId.get(s.f1)?.fulfillmentStatus).toBe("unfulfilled");
    expect(byId.get(s.f3)?.fulfillmentStatus).toBe("partially_fulfilled");
    expect(byId.get(s.f4)?.fulfillmentStatus).toBe("in_progress");
    expect(byId.get(s.f6)?.fulfillmentWarnings).toContain("LEGACY_ITEM_AMBIGUOUS");
    // Not listed: the two-fulfilment order, fully allocated work, and the failed work that keeps its allocation.
    for (const absent of [s.f2, s.f5, s.f7]) expect(byId.has(absent)).toBe(false);
  });

  it("EXPORT ROWS: one row per order with the aggregate status, and the Unfulfilled export view = the same membership", async () => {
    const s = await seed();
    const list = await listAll(s.admin);

    const all = await callRoute(orderOperationsRoutes(s.admin), "GET", "/orders/export-rows", {
      query: {},
    });
    const tab = await callRoute(orderOperationsRoutes(s.admin), "GET", "/orders/export-rows", {
      query: { view: "unfulfilled" },
    });

    expect(all.status).toBe(200);
    const rows = (
      all.body as { items: { orderId: string; fulfillmentStatus: string; items: unknown[] }[] }
    ).items;
    expect(rows).toHaveLength(7);
    for (const row of rows)
      expect(row.fulfillmentStatus).toBe(list.get(row.orderId)?.fulfillmentStatus);
    // One row per order with ORDERED quantities: F2's export row still lists both lines.
    expect(rows.find((row) => row.orderId === s.f2)?.items).toHaveLength(2);
    expect(rows.find((row) => row.orderId === s.f2)?.fulfillmentStatus).toBe("partially_fulfilled");
    const tabIds = (tab.body as { items: { orderId: string }[] }).items
      .map((row) => row.orderId)
      .sort();
    expect(tabIds).toEqual([s.f1, s.f3, s.f4, s.f6].sort());
  });

  it("HOME: counts the orders with units to allocate; blocked legacy is counted separately, never a false zero", async () => {
    const s = await seed();

    const card = await home(s.admin);

    // F1, F3, F4 still have units to allocate; F6 needs review; F2, F5, F7 have nothing left.
    expect(card.ordersToFulfill).toBe(3);
    expect(card.ordersToFulfillNeedReview).toBe(1);
    // The tab holds exactly ordersToFulfill + ordersToFulfillNeedReview rows.
    expect((await unfulfilledTab(s.admin)).length).toBe(
      card.ordersToFulfill + card.ordersToFulfillNeedReview,
    );
  });

  it("BULK FULFILL: creates only what is left (3 of 5 after 2 shipped / 2 allocated), skips what has nothing left", async () => {
    const s = await seed();

    const bulk = await BULK_RUNNERS.fulfill({
      admin: s.admin,
      principal: adminStaff,
      tenantId: HARNESS_TENANT,
      orderIds: [s.f1, s.f2, s.f3, s.f4, s.f5, s.f6, s.f7],
    });

    expect(bulk).toEqual({
      ok: true,
      results: [
        { orderId: s.f1, outcome: "ok" },
        { orderId: s.f2, outcome: "skipped", reason: "nothing_remaining" },
        { orderId: s.f3, outcome: "ok" },
        { orderId: s.f4, outcome: "ok" },
        { orderId: s.f5, outcome: "skipped", reason: "nothing_remaining" },
        { orderId: s.f6, outcome: "skipped", reason: "fulfillment_unresolved" },
        { orderId: s.f7, outcome: "skipped", reason: "nothing_remaining" },
      ],
    });
    const quantities = async (orderId: string) =>
      (await fulfilmentsOf(s.admin, orderId)).map((f) =>
        f.items.reduce((sum, i) => sum + i.quantity, 0),
      );
    expect(await quantities(s.f1)).toEqual([5]); // everything
    expect(await quantities(s.f3)).toEqual([2, 3]); // 2 shipped + exactly 3 created
    expect(await quantities(s.f4)).toEqual([2, 3]); // 2 allocated + exactly 3 created
    expect(await quantities(s.f2)).toEqual([2, 5]); // untouched
    expect(await quantities(s.f5)).toEqual([5]);
    expect(await quantities(s.f7)).toEqual([5]);
    // After bulk, everything that could be allocated is: the tab holds only the blocked legacy order.
    expect((await unfulfilledTab(s.admin)).map((item) => item.id)).toEqual([s.f6]);
    expect((await home(s.admin)).ordersToFulfill).toBe(0);
  });

  it("BULK FULFILL is flag-aware: with partial fulfilment off an order that already has a fulfilment is skipped", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: false });
    const placed = await placeTestOrderWithLines(admin, [{ productId: PRODUCT_A, quantity: 5 }]);
    // The first subset is allowed with the flag off (O-3); a SECOND consuming fulfilment is not.
    await open(admin, placed.orderId, [
      { productRef: PRODUCT_A, quantity: 2, orderItemRef: placed.lineRefs[0] as string },
    ]);

    const bulk = await BULK_RUNNERS.fulfill({
      admin,
      principal: adminStaff,
      tenantId: HARNESS_TENANT,
      orderIds: [placed.orderId],
    });

    expect(bulk).toEqual({
      ok: true,
      results: [
        { orderId: placed.orderId, outcome: "skipped", reason: "partial_fulfillment_disabled" },
      ],
    });
  });

  it("F7: a failed fulfilment keeps its allocation, so a replacement is refused until it is cancelled", async () => {
    const s = await seed();

    const replacement = await create(s.admin, s.f7, [
      {
        productRef: PRODUCT_A,
        quantity: 5,
        orderItemRef: (await fulfilmentsOf(s.admin, s.f7))[0]?.items[0]?.orderItemRef as string,
      },
    ]);

    expect(replacement.status).toBe(409);
    expect(replacement.body).toMatchObject({ code: "OVER_FULFILLMENT" });
    expect(await fulfilmentsOf(s.admin, s.f7)).toHaveLength(1);
  });

  it("a stale remaining that loses the race is a conflict in the bulk result, never a success", async () => {
    const s = await seed();
    // The bulk runner reads facts, then another request takes the last units before its create runs.
    const real = s.admin.fulfillment.create.bind(s.admin.fulfillment);
    let raced = false;
    (s.admin.fulfillment as { create: typeof real }).create = async (principal, input) => {
      if (!raced) {
        raced = true;
        const line = (await fulfilmentsOf(s.admin, s.f4))[0]?.items[0];
        await real(principal, {
          tenantId: HARNESS_TENANT,
          orderRef: s.f4,
          items: [
            { productRef: PRODUCT_A, quantity: 3, orderItemRef: line?.orderItemRef as string },
          ],
        });
      }
      return real(principal, input);
    };

    const bulk = await BULK_RUNNERS.fulfill({
      admin: s.admin,
      principal: adminStaff,
      tenantId: HARNESS_TENANT,
      orderIds: [s.f4],
    });

    expect(bulk).toEqual({
      ok: true,
      results: [{ orderId: s.f4, outcome: "failed", reason: "OVER_FULFILLMENT" }],
    });
    expect((await fulfilmentsOf(s.admin, s.f4)).map((f) => f.items[0]?.quantity)).toEqual([2, 3]);
  });
});
