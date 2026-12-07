import { expect, it } from "vitest";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireOrders } from "./composition";

it("shares refund facts between recording, list and totals without mutating the order or outbox", async () => {
  expect.hasAssertions();
  let n = 0;
  const graph = wireOrders({
    serializer: new InMemoryEventSerializer(),
    idGenerator: { generate: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}` },
    clock: { now: () => new Date("2026-10-19T09:00:00.000Z") },
  });
  const tenantId = "tenant";
  const placed = await graph.orders.place({
    tenantId,
    customerRef: "customer",
    currency: "EGP",
    items: [{ productId: "p", name: "Toy", unitPriceAmountMinor: 1000, quantity: 1 }],
    shippingAddress: { line1: "1 Nile St", city: "Cairo", postalCode: "11511", country: "EG" },
  });
  const orderId = (placed.body as { orderId: string }).orderId;
  const before = JSON.stringify(await graph.orders.getOrder({ tenantId, orderId }));
  await graph.drainOutbox();
  const eventsBefore = graph.deliveredEventTypes.length;
  expect(
    (
      await graph.orders.recordRefund({
        tenantId,
        orderId,
        paymentIntentId: "00000000-0000-4000-8000-000000000090",
        paymentRefundId: "00000000-0000-4000-8000-000000000091",
        amountMinor: 250,
        currency: "EGP",
        refundedAt: new Date(),
        source: "returns",
      })
    ).status,
  ).toBe(200);
  expect((await graph.orders.orderRefunds({ tenantId, orderId })).body).toHaveLength(1);
  expect((await graph.orders.refundTotals({ tenantId, orderIds: [orderId] })).body).toEqual(
    new Map([[orderId, 250]]),
  );
  expect(JSON.stringify(await graph.orders.getOrder({ tenantId, orderId }))).toEqual(before);
  expect(await graph.drainOutbox()).toBe(0);
  expect(graph.deliveredEventTypes).toHaveLength(eventsBefore);
});
