import { expect, it } from "vitest";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireOrders } from "./composition";
import { derivePaymentStatus } from "./domain/order-statuses";
import type { Order } from "./domain/order";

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
  const listed = (await graph.orders.listOrders({ tenantId })).body as { items: readonly Order[] };
  expect(listed.items).toHaveLength(1);
  expect(
    derivePaymentStatus(listed.items[0]!.history, {
      completedMinor: 250,
      paidMinor: listed.items[0]!.totalAmount().amountMinor,
    }),
  ).toBe("partially_refunded");
  const pending = await graph.orders.listOrders({ tenantId, paymentStatus: "pending" });
  expect((pending.body as { items: readonly unknown[] }).items).toHaveLength(0);
  const partial = await graph.orders.listOrders({ tenantId, paymentStatus: "partially_refunded" });
  expect(
    (partial.body as { items: readonly Order[] }).items.map((order) => order.id.toString()),
  ).toEqual([orderId]);
  expect(
    (
      (await graph.orders.listOrders({ tenantId: "other", paymentStatus: "partially_refunded" }))
        .body as { items: readonly unknown[] }
    ).items,
  ).toEqual([]);
  const summary = await graph.orders.salesSummary({
    tenantId,
    from: "2026-10-19",
    to: "2026-10-20",
    timezone: "UTC",
    currency: "EGP",
  });
  expect(summary.body).toMatchObject({ totalSalesMinor: 750 });
  expect(JSON.stringify(await graph.orders.getOrder({ tenantId, orderId }))).toEqual(before);
  expect(await graph.drainOutbox()).toBe(0);
  expect(graph.deliveredEventTypes).toHaveLength(eventsBefore);
  expect((await graph.orders.orderRefunds({ tenantId: "other", orderId })).body).toEqual([]);
  expect(
    (await graph.orders.refundTotals({ tenantId: "other", orderIds: [orderId] })).body,
  ).toEqual(new Map());
  expect(
    ((await graph.orders.listOrders({ tenantId: "other" })).body as { items: unknown[] }).items,
  ).toEqual([]);
  expect(
    (
      await graph.orders.salesSummary({
        tenantId: "other",
        from: "2026-10-19",
        to: "2026-10-20",
        timezone: "UTC",
        currency: "EGP",
      })
    ).body,
  ).toMatchObject({ totalSalesMinor: 0, ordersCount: 0 });
  expect(
    (
      await graph.orders.recordRefund({
        tenantId,
        orderId,
        paymentIntentId: "00000000-0000-4000-8000-000000000090",
        paymentRefundId: "00000000-0000-4000-8000-000000000092",
        amountMinor: 750,
        currency: "EGP",
        refundedAt: new Date(),
        source: "returns",
      })
    ).status,
  ).toBe(200);
  const total = (await graph.orders.refundTotals({ tenantId, orderIds: [orderId] })).body as Map<
    string,
    number
  >;
  expect(total.get(orderId)).toBe(1000);
  // Fully covered by records: no longer partial, and still not pending.
  expect(
    (
      (await graph.orders.listOrders({ tenantId, paymentStatus: "partially_refunded" })).body as {
        items: readonly unknown[];
      }
    ).items,
  ).toEqual([]);
  expect(
    (
      (await graph.orders.listOrders({ tenantId, paymentStatus: "pending" })).body as {
        items: readonly unknown[];
      }
    ).items,
  ).toEqual([]);
  expect(
    derivePaymentStatus(listed.items[0]!.history, {
      completedMinor: total.get(orderId)!,
      paidMinor: 1000,
    }),
  ).toBe("refunded");
  expect(
    (
      await graph.orders.salesSummary({
        tenantId,
        from: "2026-10-19",
        to: "2026-10-20",
        timezone: "UTC",
        currency: "EGP",
      })
    ).body,
  ).toMatchObject({ totalSalesMinor: 0 });
  expect((await graph.orders.markPaid({ tenantId, orderId, paymentRef: "pay" })).status).toBe(200);
  expect((await graph.orders.refund({ tenantId, orderId })).status).toBe(200);
  expect(
    (
      await graph.orders.salesSummary({
        tenantId,
        from: "2026-10-19",
        to: "2026-10-20",
        timezone: "UTC",
        currency: "EGP",
      })
    ).body,
  ).toMatchObject({ totalSalesMinor: 0 });
});
