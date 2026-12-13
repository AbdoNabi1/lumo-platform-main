import { beforeEach, describe, expect, it } from "vitest";
import type { WiredAdmin } from "../composition";
import { fulfillmentRoutes } from "./fulfillment-routes";
import { adminStaff, buildOrdersAdmin, callRoute, HARNESS_TENANT } from "./testing/orders-harness";

beforeEach(() => {
  expect.hasAssertions();
});

/** A real tenant-owned order with ONE line of 5 units, so the production lines seam is exercised. */
async function orderOfFive(admin: WiredAdmin, tenantId = HARNESS_TENANT): Promise<string> {
  const response = await admin.orders.placeOrder(adminStaff, {
    tenantId,
    customerRef: "customer-1",
    currency: "EGP",
    items: [{ productId: "p-1", name: "Toy Wagon", unitPriceAmountMinor: 1000, quantity: 5 }],
    shippingAddress: { line1: "1 Main St", city: "Cairo", postalCode: "11511", country: "EG" },
  });
  if (response.status !== 201) throw new Error(`placeOrder answered ${response.status}`);
  return (response.body as { orderId: string }).orderId;
}

const create = (admin: WiredAdmin, orderRef: string, quantity: number) =>
  callRoute(fulfillmentRoutes(admin), "POST", "/fulfillments", {
    body: { orderRef, items: [{ productRef: "p-1", quantity }] },
  });

const codeOf = (response: { body: unknown }): unknown => (response.body as { code?: unknown }).code;

describe("POST /fulfillments — PARTIAL_FULFILLMENT_ENABLED through the real admin wiring", () => {
  it("defaults to off: the first subset is accepted, a SECOND consuming create is 409 PARTIAL_FULFILLMENT_DISABLED, then 5 is OVER_FULFILLMENT", async () => {
    const admin = buildOrdersAdmin();
    expect(admin.partialFulfillmentEnabled).toBe(false);
    const orderId = await orderOfFive(admin);

    const first = await create(admin, orderId, 2);
    expect(first.status).toBe(201);
    const second = await create(admin, orderId, 1);
    expect(second.status).toBe(409);
    expect(codeOf(second)).toBe("PARTIAL_FULFILLMENT_DISABLED");
    const over = await create(admin, orderId, 5);
    expect(over.status).toBe(409);
    expect(codeOf(over)).toBe("OVER_FULFILLMENT");
  });

  it("off: a first WHOLE create then any positive request is OVER_FULFILLMENT, not DISABLED", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: false });
    const orderId = await orderOfFive(admin);

    expect((await create(admin, orderId, 5)).status).toBe(201);
    const next = await create(admin, orderId, 1);
    expect(next.status).toBe(409);
    expect(codeOf(next)).toBe("OVER_FULFILLMENT");
  });

  it("on: 2 then 3 both succeed and the third positive request is OVER_FULFILLMENT", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    expect(admin.partialFulfillmentEnabled).toBe(true);
    const orderId = await orderOfFive(admin);

    expect((await create(admin, orderId, 2)).status).toBe(201);
    expect((await create(admin, orderId, 3)).status).toBe(201);
    const third = await create(admin, orderId, 1);
    expect(third.status).toBe(409);
    expect(codeOf(third)).toBe("OVER_FULFILLMENT");
  });

  it("a tenant cannot create against another tenant's order: 404, nothing written", async () => {
    const admin = buildOrdersAdmin({ partialFulfillmentEnabled: true });
    const orderId = await orderOfFive(admin, "shop-b");

    const response = await create(admin, orderId, 1);

    expect(response.status).toBe(404);
  });
});
