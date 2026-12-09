import { expect, it } from "vitest";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { Principal } from "@platform/contracts";
import type { OrderController, OrderRefundRecord } from "@platform/orders";
import { wireAdmin } from "./composition";

it("exposes both guarded refund read ports through the real admin graph", async () => {
  expect.hasAssertions();
  const admin = wireAdmin({
    serializer: new InMemoryEventSerializer(),
    idGenerator: { generate: () => "00000000-0000-4000-8000-000000000001" },
    clock: { now: () => new Date(0) },
  });
  const staff: Principal = { id: "staff-1", kind: "staff", roles: ["admin"], tenantId: "tenant-1" };
  const orderId = "00000000-0000-4000-8000-000000000002";
  expect((await admin.orders.orderRefunds(staff, { tenantId: "tenant-1", orderId })).body).toEqual(
    [],
  );
  expect(
    (await admin.orders.refundTotalsOf(staff, { tenantId: "tenant-1", orderIds: [orderId] })).body,
  ).toEqual(new Map());
});

it("reads a recorded refund back through the admin graph's guarded ports (populated)", async () => {
  expect.hasAssertions();
  let n = 0;
  const admin = wireAdmin({
    serializer: new InMemoryEventSerializer(),
    idGenerator: {
      generate: () => `00000000-0000-4000-8000-${(n += 1).toString().padStart(12, "0")}`,
    },
    clock: { now: () => new Date(0) },
  });
  const staff: Principal = { id: "staff-1", kind: "staff", roles: ["admin"], tenantId: "tenant-1" };
  const placed = await admin.orders.placeOrder(staff, {
    tenantId: "tenant-1",
    customerRef: "customer-1",
    currency: "EGP",
    items: [{ productId: "p-1", name: "Toy", unitPriceAmountMinor: 1000, quantity: 1 }],
    shippingAddress: { line1: "1 Main St", city: "Cairo", postalCode: "11511", country: "EG" },
  });
  const orderId = (placed.body as { orderId: string }).orderId;
  // The same controller the order route and the consumer record through (the facade exposes reads only).
  const controller = (admin.orders as unknown as { readonly orders: OrderController }).orders;
  const recorded = await controller.recordRefund({
    tenantId: "tenant-1",
    orderId,
    paymentIntentId: "00000000-0000-4000-8000-0000000000a1",
    paymentRefundId: "00000000-0000-4000-8000-0000000000b1",
    amountMinor: 250,
    currency: "EGP",
    refundedAt: new Date("2026-07-06T10:00:00.000Z"),
    source: "returns",
  });
  expect(recorded).toMatchObject({ status: 200, body: { recorded: true } });

  const records = await admin.orders.orderRefunds(staff, { tenantId: "tenant-1", orderId });
  expect(records.status).toBe(200);
  expect(records.body as readonly OrderRefundRecord[]).toMatchObject([
    { orderId, amountMinor: 250, currency: "EGP", source: "returns" },
  ]);
  const totals = await admin.orders.refundTotalsOf(staff, {
    tenantId: "tenant-1",
    orderIds: [orderId],
  });
  expect((totals.body as ReadonlyMap<string, number>).get(orderId)).toBe(250);
  // Another shop sees nothing.
  const other = await admin.orders.refundTotalsOf(
    { ...staff, tenantId: "tenant-2" },
    { tenantId: "tenant-2", orderIds: [orderId] },
  );
  expect((other.body as ReadonlyMap<string, number>).size).toBe(0);
});
