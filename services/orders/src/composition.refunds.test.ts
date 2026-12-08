import { describe, expect, it, vi } from "vitest";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { TransactionClient } from "@platform/db";
import type { IntegrationEvent } from "@platform/domain-events";
import type { Logger } from "@platform/utils";
import { wireOrders } from "./composition";
import type { RecordOrderRefund } from "./application/record-order-refund.use-case";
import {
  OrdersRefundCompletedConsumer,
  type RefundCompletedPayload,
} from "./interfaces/refund-completed.consumer";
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

describe("the order route and the refund-completed consumer record ONE row per refund (either order)", () => {
  const tenantId = "tenant";
  const intentId = "00000000-0000-4000-8000-000000000090";
  const refundId = "00000000-0000-4000-8000-000000000091";

  async function build() {
    let n = 0;
    const graph = wireOrders({
      serializer: new InMemoryEventSerializer(),
      idGenerator: { generate: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}` },
      clock: { now: () => new Date("2026-10-19T09:00:00.000Z") },
    });
    const placed = await graph.orders.place({
      tenantId,
      customerRef: "customer",
      currency: "EGP",
      items: [{ productId: "p", name: "Toy", unitPriceAmountMinor: 1000, quantity: 1 }],
      shippingAddress: { line1: "1 Nile St", city: "Cairo", postalCode: "11511", country: "EG" },
    });
    const orderId = (placed.body as { orderId: string }).orderId;
    // The consumer's recorder is the SAME recorder the route reaches through the controller.
    const recorder = {
      executeIn: async (input: Parameters<typeof graph.orders.recordRefund>[0]) => {
        const response = await graph.orders.recordRefund(input);
        return { ok: true as const, value: response.body };
      },
    };
    const consumer = new OrdersRefundCompletedConsumer({
      recordOrderRefund: recorder as unknown as RecordOrderRefund,
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger,
    });
    const deliver = () =>
      consumer.handleAtomic(
        {
          messageId: "message-1",
          type: "payments.refund.completed",
          eventVersion: 1,
          aggregateId: intentId,
          aggregateType: "refund",
          occurredAt: "2026-10-19T09:00:05.000Z",
          correlationId: "c",
          causationId: "c",
          metadata: {},
          tenantId,
          payload: {
            orderRef: orderId,
            amountMinor: 400,
            currency: "EGP",
            state: "completed",
            refundId,
            paymentIntentId: intentId,
            refundKey: `${orderId}:order-refund:0`,
          },
        } as IntegrationEvent<RefundCompletedPayload>,
        {} as TransactionClient,
      );
    const route = () =>
      graph.orders.recordRefund({
        tenantId,
        orderId,
        paymentIntentId: intentId,
        paymentRefundId: refundId,
        amountMinor: 400,
        currency: "EGP",
        refundedAt: new Date("2026-10-19T09:00:00.000Z"),
        source: "order_route",
      });
    return { graph, orderId, deliver, route };
  }

  it("route first, then the consumer: one row, the route's source and time", async () => {
    const { graph, orderId, deliver, route } = await build();
    expect(await route()).toMatchObject({ status: 200, body: { recorded: true } });
    await deliver();
    const rows = (await graph.orders.orderRefunds({ tenantId, orderId })).body as readonly {
      source: string;
      amountMinor: number;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "order_route", amountMinor: 400 });
  });

  it("consumer first, then the route: one row (classified the same), the route sees a duplicate", async () => {
    const { graph, orderId, deliver, route } = await build();
    await deliver();
    expect(await route()).toMatchObject({
      status: 200,
      body: { recorded: false, reason: "duplicate" },
    });
    const rows = (await graph.orders.orderRefunds({ tenantId, orderId })).body as readonly {
      source: string;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.source).toBe("order_route");
    expect((await graph.orders.refundTotals({ tenantId, orderIds: [orderId] })).body).toEqual(
      new Map([[orderId, 400]]),
    );
  });
});
