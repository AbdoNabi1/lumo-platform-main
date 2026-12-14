import { beforeEach, describe, expect, it } from "vitest";
import type { FulfillmentOrder } from "@platform/fulfillment";
import type { WiredAdmin } from "../composition";
import { adminRoutes } from "./admin-routes";
import { fulfillmentRoutes } from "./fulfillment-routes";
import type { OrderFulfilmentFactsDto } from "./order-fulfilment-facts";
import {
  adminStaff,
  buildOrdersAdmin,
  callRoute,
  HARNESS_TENANT,
  placeTestOrderWithLines,
} from "./testing/orders-harness";

/**
 * Wave 3b-1b-2 T2-C — the order DETAIL carries the fulfilment facts and the capability, the order LIST
 * carries the capability, and both directions of the mixed-version matrix hold on the wire:
 *  - an OLD consumer (it knows only the pre-3b-1b-2 fields) reads the NEW payload unchanged;
 *  - an OLD API (no capability, no facts) is read by a NEW consumer as UNSUPPORTED, never as "zero remaining".
 */
beforeEach(() => {
  expect.hasAssertions();
});

interface DetailBody {
  readonly id: string;
  readonly fulfillmentStatus: string;
  readonly fulfilledUnits: number | null;
  readonly totalUnits: number;
  readonly fulfillmentWarnings: readonly string[];
  readonly supportsPartialFulfillment?: boolean;
  readonly fulfillment?: OrderFulfilmentFactsDto;
}

const detail = async (admin: WiredAdmin, orderId: string): Promise<DetailBody> => {
  const response = await callRoute(adminRoutes(admin), "GET", "/orders/:orderId", {
    params: { orderId },
  });
  expect(response.status).toBe(200);
  return response.body as DetailBody;
};

async function open(
  admin: WiredAdmin,
  orderRef: string,
  items: readonly { productRef: string; quantity: number; orderItemRef: string }[],
): Promise<string> {
  const created = await callRoute(fulfillmentRoutes(admin), "POST", "/fulfillments", {
    body: { orderRef, items },
  });
  expect(created.status).toBe(201);
  return (created.body as { fulfillmentOrderId: string }).fulfillmentOrderId;
}

const markShipped = async (admin: WiredAdmin, fulfillmentOrderId: string) =>
  expect(
    (
      await callRoute(
        fulfillmentRoutes(admin),
        "POST",
        "/fulfillments/:fulfillmentOrderId/mark-shipped",
        {
          params: { fulfillmentOrderId },
          body: {},
        },
      )
    ).status,
  ).toBe(200);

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

/** F2, the shared two-fulfilment fixture: line A ×5, line B ×2; {A×2} dispatched, {A×3, B×2} picking_started. */
async function f2(admin: WiredAdmin) {
  const order = await placeTestOrderWithLines(admin, [
    { productId: "p-a", quantity: 5, variantRef: "v1" },
    { productId: "p-b", quantity: 2 },
  ]);
  const [a, b] = order.lineRefs as [string, string];
  const first = await open(admin, order.orderId, [
    { productRef: "p-a", quantity: 2, orderItemRef: a },
  ]);
  await markShipped(admin, first);
  const second = await open(admin, order.orderId, [
    { productRef: "p-a", quantity: 3, orderItemRef: a },
    { productRef: "p-b", quantity: 2, orderItemRef: b },
  ]);
  await walk(admin, second, ["reservation_requested", "confirmed", "picking_started"]);
  return { ...order, a, b, first, second };
}

describe("GET /orders/:orderId — fulfillment facts (fixture F2: two fulfilments)", () => {
  it("carries the exact per-line and total numbers of the shared fixture", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const s = await f2(admin);

    const body = await detail(admin, s.orderId);

    expect(body.supportsPartialFulfillment).toBe(true);
    expect(body.fulfillmentStatus).toBe("partially_fulfilled");
    expect(body.fulfillment).toEqual({
      status: "partially_fulfilled",
      exact: true,
      totals: {
        orderedUnits: 7,
        allocatedUnits: 7,
        allocatedUnshippedUnits: 5,
        shippedUnits: 2,
        deliveredUnits: 0,
        remainingToAllocate: 0,
        knownRemainingToAllocate: 0,
      },
      lines: [
        {
          orderItemRef: s.a,
          productRef: "p-a",
          variantRef: "v1",
          orderedUnits: 5,
          allocatedUnits: 5,
          allocatedUnshippedUnits: 3,
          shippedUnits: 2,
          deliveredUnits: 0,
          remainingToAllocate: 0,
          state: "exact",
        },
        {
          orderItemRef: s.b,
          productRef: "p-b",
          variantRef: null,
          orderedUnits: 2,
          allocatedUnits: 2,
          allocatedUnshippedUnits: 2,
          shippedUnits: 0,
          deliveredUnits: 0,
          remainingToAllocate: 0,
          state: "exact",
        },
      ],
      warnings: [],
      canCreate: { allowed: false, reason: "NOTHING_REMAINING" },
      canUseWholeOrderCarrier: {
        allowed: false,
        reason: "CARRIER_PARTIAL_UNSUPPORTED",
        targetFulfillmentId: null,
      },
    });
    // The legacy summary fields are the SAME numbers (one source).
    expect([body.fulfilledUnits, body.totalUnits]).toEqual([2, 7]);
  });

  it("a never-fulfilled order can be created and shipped by the carrier; a partial leaves only the remainder", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-a", quantity: 5 },
    ]);

    const fresh = (await detail(admin, orderId)).fulfillment;
    expect(fresh).toMatchObject({
      exact: true,
      canCreate: { allowed: true, reason: null },
      canUseWholeOrderCarrier: { allowed: true, reason: null, targetFulfillmentId: null },
      lines: [{ orderedUnits: 5, allocatedUnits: 0, shippedUnits: 0, remainingToAllocate: 5 }],
    });

    await open(admin, orderId, [
      { productRef: "p-a", quantity: 2, orderItemRef: lineRefs[0] as string },
    ]);
    const after = (await detail(admin, orderId)).fulfillment;
    expect(after).toMatchObject({
      canCreate: { allowed: true, reason: null },
      canUseWholeOrderCarrier: { allowed: false, reason: "CARRIER_PARTIAL_UNSUPPORTED" },
      lines: [
        { allocatedUnits: 2, allocatedUnshippedUnits: 2, shippedUnits: 0, remainingToAllocate: 3 },
      ],
      totals: { remainingToAllocate: 3, knownRemainingToAllocate: 3 },
    });
  });

  it("a whole target names itself; every unit shipped is ALREADY_SHIPPED (the carrier view's reason, too)", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-a", quantity: 5 },
    ]);
    const whole = await open(admin, orderId, [
      { productRef: "p-a", quantity: 5, orderItemRef: lineRefs[0] as string },
    ]);

    expect((await detail(admin, orderId)).fulfillment?.canUseWholeOrderCarrier).toEqual({
      allowed: true,
      reason: null,
      targetFulfillmentId: whole,
    });

    await markShipped(admin, whole);
    const shipped = await detail(admin, orderId);
    expect(shipped.fulfillment?.canUseWholeOrderCarrier).toEqual({
      allowed: false,
      reason: "ALREADY_SHIPPED",
      targetFulfillmentId: null,
    });
    expect(shipped.fulfillment?.canCreate).toEqual({ allowed: false, reason: "NOTHING_REMAINING" });
    expect(shipped.fulfillmentStatus).toBe("fulfilled");
  });

  it("with the flag OFF a second consuming create is refused in the facts too (PARTIAL_FULFILLMENT_DISABLED)", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: false });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-a", quantity: 5 },
    ]);
    await open(admin, orderId, [
      { productRef: "p-a", quantity: 2, orderItemRef: lineRefs[0] as string },
    ]);

    const body = await detail(admin, orderId);

    expect(body.supportsPartialFulfillment).toBe(false);
    expect(body.fulfillment?.canCreate).toEqual({
      allowed: false,
      reason: "PARTIAL_FULFILLMENT_DISABLED",
    });
    // The remaining number is still exact (3), so a viewer sees what is left.
    expect(body.fulfillment?.totals.remainingToAllocate).toBe(3);
  });

  it("a cancelled order cannot be fulfilled or shipped: ORDER_NOT_OPEN", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const { orderId } = await placeTestOrderWithLines(admin, [{ productId: "p-a", quantity: 5 }]);
    expect(
      (
        await admin.orders.advanceOrder(adminStaff, {
          tenantId: HARNESS_TENANT,
          orderId,
          toStatus: "cancelled",
        })
      ).status,
    ).toBe(200);

    const facts = (await detail(admin, orderId)).fulfillment;

    expect(facts?.canCreate).toEqual({ allowed: false, reason: "ORDER_NOT_OPEN" });
    expect(facts?.canUseWholeOrderCarrier).toMatchObject({
      allowed: false,
      reason: "ORDER_NOT_OPEN",
    });
  });

  it("legacy data the accounting cannot attribute is UNKNOWN (null numbers + warning), never zero", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const { orderId, lineRefs } = await placeTestOrderWithLines(admin, [
      { productId: "p-c", quantity: 3 },
      { productId: "p-c", quantity: 2 },
    ]);
    const shipped = await open(admin, orderId, [
      { productRef: "p-c", quantity: 3, orderItemRef: lineRefs[0] as string },
    ]);
    await markShipped(admin, shipped);
    const listed = await admin.fulfillment.listByOrder(adminStaff, {
      tenantId: HARNESS_TENANT,
      orderRef: orderId,
    });
    const [legacy] = listed.body as readonly FulfillmentOrder[];
    const items = legacy?.items as unknown as { productRef: unknown; quantity: number }[];
    items[0] = { productRef: items[0]?.productRef, quantity: 3 };

    const body = await detail(admin, orderId);

    expect(body.fulfillment?.exact).toBe(false);
    expect(body.fulfillment?.lines.map((line) => line.state)).toEqual(["unknown", "unknown"]);
    expect(body.fulfillment?.lines.map((line) => line.remainingToAllocate)).toEqual([null, null]);
    expect(body.fulfillment?.lines.map((line) => line.shippedUnits)).toEqual([null, null]);
    expect(body.fulfillment?.totals).toMatchObject({
      shippedUnits: null,
      remainingToAllocate: null,
      knownRemainingToAllocate: 0,
    });
    expect(body.fulfillment?.warnings.map((warning) => warning.code)).toContain(
      "LEGACY_ITEM_AMBIGUOUS",
    );
    expect(body.fulfillment?.canCreate).toEqual({
      allowed: false,
      reason: "LEGACY_FULFILMENT_AMBIGUOUS",
    });
    expect(body.fulfilledUnits).toBeNull();
  });
});

describe("GET /orders — the capability beside the page", () => {
  const page = async (admin: WiredAdmin) => {
    const response = await callRoute(adminRoutes(admin), "GET", "/orders", { query: {} });
    expect(response.status).toBe(200);
    return response.body as {
      readonly items: readonly DetailBody[];
      readonly supportsPaymentStatusFilter: boolean;
      readonly supportsPartialFulfillment?: boolean;
    };
  };

  it("is the boot-time flag: false by default, true when PARTIAL_FULFILLMENT_ENABLED is on", async () => {
    for (const enabled of [undefined, false, true]) {
      const admin = buildOrdersAdmin(
        enabled === undefined ? {} : { partialFulfillmentEnabled: enabled },
      );
      await placeTestOrderWithLines(admin, [{ productId: "p-a", quantity: 1 }]);

      const body = await page(admin);

      expect(body.supportsPartialFulfillment).toBe(enabled === true);
      expect(body.supportsPaymentStatusFilter).toBe(true);
      expect(body.items).toHaveLength(1);
    }
  });

  it("an admin wired WITHOUT the dependency answers an explicit false (never absent, never true)", async () => {
    const admin = buildOrdersAdmin();
    await placeTestOrderWithLines(admin, [{ productId: "p-a", quantity: 1 }]);
    const withoutDep = { ...admin, partialFulfillmentEnabled: undefined } as unknown as WiredAdmin;

    expect((await page(withoutDep)).supportsPartialFulfillment).toBe(false);
    expect(
      (await detail(withoutDep, (await page(withoutDep)).items[0]?.id ?? ""))
        .supportsPartialFulfillment,
    ).toBe(false);
  });
});

/** What the pre-3b-1b-2 web validated and read (`lib/api/orders.ts` before this wave): nothing of the new fields. */
const OLD_DETAIL_KEYS = [
  "id",
  "orderNumber",
  "customerRef",
  "status",
  "currency",
  "totalMinor",
  "createdAt",
  "items",
  "shippingAddress",
  "billingAddress",
  "totals",
  "checkoutRef",
  "paymentRef",
  "fulfillmentRef",
  "history",
  "paymentStatus",
  "fulfillmentStatus",
  "paymentProvider",
  "shippingMethod",
  "refundable",
  "refundedMinor",
  "refundableBalanceMinor",
  "canRefund",
  "refunds",
  "archivedAt",
  "note",
  "tags",
  "timelineEntries",
] as const;
const OLD_LIST_KEYS = [
  "id",
  "orderNumber",
  "customerRef",
  "customerName",
  "status",
  "currency",
  "totalMinor",
  "createdAt",
  "itemCount",
  "shippingMethod",
  "shippingName",
  "paymentStatus",
  "fulfillmentStatus",
  "archivedAt",
  "tags",
] as const;

describe("mixed versions on the wire (Sol R9: wire safety is not feature availability)", () => {
  it("OLD consumer + NEW API: every field an old client reads is still there; the additions are only additive", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const s = await f2(admin);

    const body = (await detail(admin, s.orderId)) as unknown as Record<string, unknown>;
    const listPage = await callRoute(adminRoutes(admin), "GET", "/orders", { query: {} });
    const row = (listPage.body as { items: Record<string, unknown>[] }).items.find(
      (item) => item["id"] === s.orderId,
    );

    for (const key of OLD_DETAIL_KEYS) expect(body, `detail.${key}`).toHaveProperty(key);
    for (const key of OLD_LIST_KEYS) expect(row, `list.${key}`).toHaveProperty(key);
    // An old badge only knows four values; the fifth is the one documented cosmetic difference (a raw token).
    expect(body["fulfillmentStatus"]).toBe("partially_fulfilled");
    // The detail's payload round-trips as JSON (no Map/Date/undefined leaks an old parser would choke on).
    expect(() => JSON.parse(JSON.stringify(body))).not.toThrow();
    expect(JSON.parse(JSON.stringify(body))).toMatchObject({ fulfillment: { exact: true } });
  });

  it("NEW consumer + OLD API: the NEW API always sends the capability together with the facts (both or neither)", async () => {
    // What a pre-3b-1b-2 API sent is these fields minus the two new keys; the new consumer's rule is
    // "absent = unsupported" (pinned in admin-web). The API half: never one without the other, and a flag-off
    // API says so explicitly (`false`), so "absent" always means an OLD API.
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: false });
    const { orderId } = await placeTestOrderWithLines(admin, [{ productId: "p-a", quantity: 5 }]);

    const body = await detail(admin, orderId);

    expect(typeof body.supportsPartialFulfillment).toBe("boolean");
    expect(body.fulfillment).toBeDefined();
    expect(body.fulfillment?.lines[0]?.remainingToAllocate).toBe(5);
    // The old payload, as a new consumer sees it, is these same bytes minus the two new keys: still valid,
    // and its remaining numbers are not derivable from it (the consumer must treat it as unsupported).
    const oldPayload: Record<string, unknown> = { ...body };
    delete oldPayload["supportsPartialFulfillment"];
    delete oldPayload["fulfillment"];
    for (const key of OLD_DETAIL_KEYS) expect(oldPayload).toHaveProperty(key);
    expect(oldPayload["fulfilledUnits"]).toBe(0);
  });
});
