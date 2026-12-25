import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OrderRefundSettlement, prismaOrderRefundRestock } from "@platform/admin";
import {
  PrismaProcessedEventStore,
  type Database,
  type TransactionClient,
  PrismaUnitOfWork,
} from "@platform/db";
import { createTestPrismaClient, ensureRlsProbeRole, setRlsProbeRole } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import {
  wireInventory,
  wireReleaseOrderUnits,
  wireRestockReturnedItems,
} from "@platform/inventory";
import { EventConsumer, InMemoryDeadLetterStore, RetryPolicy } from "@platform/messaging";
import { PrismaOrderRefundRequestRepository, type RefundCompletedPayload } from "@platform/orders";
import type { RuntimeCore } from "../composition";
import { buildOrderStockStores } from "./inventory-shipment-commit.consumers";
import { OrderRefundSettlementHandler } from "./order-refund-settlement.consumers";

/**
 * The REAL settlement, stores, row locks and Postgres inbox against a throwaway PostgreSQL (CI `db-integration`;
 * never production). Every handler transaction runs as the NOBYPASSRLS probe role with no tenant scope set, so a
 * handler that did not scope its own transaction would see nothing. Skipped without `DATABASE_URL_TEST`.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const RUN = crypto.randomUUID();
const TENANT = `refund-settlement-${RUN}`;
const RLS_TABLES = [
  { schema: "orders", table: "orders" },
  { schema: "orders", table: "order_events" },
  { schema: "orders", table: "order_items" },
  { schema: "orders", table: "order_shipping_addresses" },
  { schema: "orders", table: "order_refund_requests" },
  { schema: "orders", table: "order_refund_request_lines" },
  { schema: "fulfillment", table: "fulfillment_orders" },
  { schema: "fulfillment", table: "fulfillment_attempts" },
  { schema: "inventory", table: "inventory_items" },
  { schema: "inventory", table: "reservations" },
  { schema: "inventory", table: "inventory_adjustments" },
  { schema: "platform", table: "outbox" },
  { schema: "platform", table: "inbox_processed_events" },
] as const;

/** Every interactive transaction runs as the enforcing role, its tenant scope unset. */
function enforcing(prisma: Database): Database {
  return new Proxy(prisma, {
    get(target, property) {
      if (property === "$transaction") {
        return (work: (tx: TransactionClient) => Promise<unknown>, options?: unknown) =>
          target.$transaction(async (tx) => {
            await setRlsProbeRole(tx);
            return work(tx);
          }, options as never);
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

describe.runIf(Boolean(databaseUrl))("refund request settlement in the worker (Postgres)", () => {
  let prisma: Database;
  const serializer = new InMemoryEventSerializer();
  const clock = { now: () => new Date("2026-12-24T10:00:00.000Z") };
  const idGenerator = { generate: () => crypto.randomUUID() };
  const silent = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => silent,
  };

  beforeAll(async () => {
    prisma = createTestPrismaClient(databaseUrl);
    await ensureRlsProbeRole(prisma, RLS_TABLES);
  });
  afterAll(async () => {
    const where = { tenantId: TENANT };
    await prisma.processedEvent.deleteMany({ where: { consumerGroup: { endsWith: RUN } } });
    await prisma.orderRefundRequestLine.deleteMany({ where });
    await prisma.orderRefundRequest.deleteMany({ where });
    await prisma.reservation.deleteMany({ where });
    await prisma.inventoryItem.deleteMany({ where });
    await prisma.outboxEntry.deleteMany({ where });
    await prisma.orderShippingAddress.deleteMany({ where });
    await prisma.orderEvent.deleteMany({ where });
    await prisma.orderItem.deleteMany({ where });
    await prisma.order.deleteMany({ where });
    await prisma.$disconnect();
  });

  /** Three units ordered and held, two of them asked back before they shipped. */
  async function seed() {
    const [orderId, lineId, productId, variantId, requestId] = Array.from({ length: 5 }, () =>
      crypto.randomUUID(),
    ) as [string, string, string, string, string];
    const at = clock.now();
    await prisma.order.create({
      data: {
        id: orderId,
        tenantId: TENANT,
        orderNumber: `RS-${orderId.slice(0, 8)}`,
        customerRef: "customer-1",
        currency: "EGP",
      },
    });
    await prisma.orderEvent.create({
      data: {
        id: crypto.randomUUID(),
        tenantId: TENANT,
        orderId,
        type: "placed",
        occurredAt: at,
      },
    });
    await prisma.orderShippingAddress.create({
      data: {
        orderId,
        tenantId: TENANT,
        line1: "1 Main",
        city: "Cairo",
        postalCode: "11511",
        country: "EG",
      },
    });
    await prisma.orderItem.create({
      data: {
        id: lineId,
        tenantId: TENANT,
        orderId,
        productRef: productId,
        variantRef: variantId,
        sku: "SKU",
        name: "Shirt",
        unitPriceAmountMinor: 1_000,
        quantity: 3,
      },
    });
    const { inventory } = wireInventory({ serializer, idGenerator, clock, prisma });
    const row = { tenantId: TENANT, productId, variantId, warehouseId: `wh-${RUN}` };
    expect((await inventory.receive({ ...row, quantity: 10 })).status).toBe(200);
    expect((await inventory.reserve({ ...row, quantity: 3, reference: orderId })).status).toBe(201);
    const refundKey = `${orderId}:order-refund:${requestId}`;
    await new PrismaUnitOfWork(prisma).run((tx) =>
      new PrismaOrderRefundRequestRepository({ prisma }).insertIfAbsent(
        {
          id: requestId,
          orderId,
          refundKey,
          state: "open",
          amountMinor: 2_000,
          shippingMinor: 0,
          currency: "EGP",
          reason: null,
          notifyCustomer: true,
          actorId: "staff-1",
          createdAt: at,
          settledAt: null,
          lines: [{ orderItemId: lineId, from: "unfulfilled", quantity: 2, amountMinor: 2_000 }],
        },
        TENANT,
        tx,
      ),
    );
    const read = async () => {
      const [item, request] = await Promise.all([
        prisma.inventoryItem.findFirstOrThrow({
          where: { tenantId: TENANT, productRef: productId },
        }),
        prisma.orderRefundRequest.findFirstOrThrow({ where: { tenantId: TENANT, id: requestId } }),
      ]);
      return [request.state, item.onHand, item.reserved];
    };
    return { orderId, refundKey, read };
  }

  function consumerFor(to: "done" | "void") {
    const enforced = enforcing(prisma);
    const core = { prisma: enforced, serializer, clock, idGenerator } as unknown as RuntimeCore;
    const deadLetters = new InMemoryDeadLetterStore();
    const stores = buildOrderStockStores(core);
    const stock = { prisma: enforced, serializer, clock, idGenerator };
    const settlement = new OrderRefundSettlement({
      ...stores,
      requests: new PrismaOrderRefundRequestRepository({ prisma: enforced }),
      release: wireReleaseOrderUnits(stock),
      restock: prismaOrderRefundRestock(wireRestockReturnedItems(stock), stores.fulfilments),
    });
    const consumer = new EventConsumer<RefundCompletedPayload, TransactionClient>(
      new OrderRefundSettlementHandler(to, { settlement, logger: silent }),
      {
        serializer,
        processedEvents: new PrismaProcessedEventStore(prisma, `${to}-${RUN}`),
        deadLetters,
        retryPolicy: new RetryPolicy({
          maxAttempts: 3,
          baseDelayMs: 1,
          factor: 2,
          maxDelayMs: 1,
          jitter: () => 0,
        }),
        clock,
        logger: silent,
        sleep: () => Promise.resolve(),
        unitOfWork: new PrismaUnitOfWork(enforced),
      },
    );
    const deliver = async (orderRef: string, refundKey: string | undefined) => {
      const type = to === "done" ? "payments.refund.completed" : "payments.refund.failed";
      const intentId = crypto.randomUUID();
      const sent = serializer.serialize({
        messageId: crypto.randomUUID(),
        type,
        eventVersion: 1,
        aggregateId: intentId,
        aggregateType: "payment_intent",
        occurredAt: clock.now().toISOString(),
        correlationId: "c",
        causationId: "c",
        tenantId: TENANT,
        metadata: {},
        payload: {
          orderRef,
          amountMinor: 2_000,
          currency: "EGP",
          state: to === "done" ? "completed" : "failed",
          refundId: crypto.randomUUID(),
          paymentIntentId: intentId,
          ...(refundKey === undefined ? {} : { refundKey }),
        },
      });
      await consumer.consume({
        topic: `${type}.v1`,
        key: intentId,
        value: sent.data,
        headers: {
          type: sent.type,
          eventVersion: String(sent.eventVersion),
          contentType: sent.contentType,
        },
      });
      expect(deadLetters.snapshot()).toEqual([]);
    };
    return deliver;
  }

  it("failed, then paid after all, then paid again: the units go back on sale exactly once", async () => {
    const { orderId, refundKey, read } = await seed();
    const [paid, unpaid] = [consumerFor("done"), consumerFor("void")];
    expect(await read()).toEqual(["open", 10, 3]);
    await unpaid(orderId, refundKey);
    expect(await read()).toEqual(["void", 10, 3]);
    await paid(orderId, refundKey);
    expect(await read()).toEqual(["done", 10, 1]);
    await paid(orderId, refundKey);
    await unpaid(orderId, refundKey);
    expect(await read()).toEqual(["done", 10, 1]);
  });

  it("two paid events at once free the units once", async () => {
    const { orderId, refundKey, read } = await seed();
    await Promise.all([
      consumerFor("done")(orderId, refundKey),
      consumerFor("done")(orderId, refundKey),
    ]);
    expect(await read()).toEqual(["done", 10, 1]);
  });

  it("shipped units go back to their shelf once, even when two paid events arrive at once", async () => {
    const { orderId, refundKey, read } = await seed();
    const request = await prisma.orderRefundRequest.findFirstOrThrow({
      where: { tenantId: TENANT, orderId },
      include: { lines: true },
    });
    const item = await prisma.orderItem.findFirstOrThrow({ where: { tenantId: TENANT, orderId } });
    const shelf = await prisma.inventoryItem.findFirstOrThrow({
      where: { tenantId: TENANT, productRef: item.productRef },
    });
    await prisma.inventoryAdjustment.create({
      data: {
        id: crypto.randomUUID(),
        tenantId: TENANT,
        itemId: shelf.id,
        productRef: shelf.productRef,
        variantRef: shelf.variantRef,
        warehouseId: shelf.warehouseId,
        kind: "order_shipment",
        delta: -2,
        onHandAfter: 10,
        reservedAfter: 3,
        orderRef: orderId,
        fulfillmentOrderId: crypto.randomUUID(),
      },
    });
    await prisma.orderRefundRequestLine.updateMany({
      where: { tenantId: TENANT, requestId: request.id },
      data: {
        source: "fulfilled",
        restockItemId: shelf.id,
        restockWarehouseId: shelf.warehouseId,
      },
    });
    await Promise.all([
      consumerFor("done")(orderId, refundKey),
      consumerFor("done")(orderId, refundKey),
    ]);
    await consumerFor("done")(orderId, refundKey);
    expect(await read()).toEqual(["done", 12, 3]);
    const [line] = await prisma.orderRefundRequestLine.findMany({
      where: { tenantId: TENANT, requestId: request.id },
    });
    expect(line?.restockedQuantity).toBe(2);
    expect(
      await prisma.inventoryAdjustment.findMany({
        where: { tenantId: TENANT, kind: "order_refund", orderRef: orderId },
        select: { delta: true, refundRequestId: true, actorId: true },
      }),
    ).toEqual([{ delta: 2, refundRequestId: request.id, actorId: "staff-1" }]);
  });

  it("acknowledges refunds made elsewhere: no key, another key, an order that is not a uuid", async () => {
    const { orderId, refundKey, read } = await seed();
    const paid = consumerFor("done");
    await paid(orderId, undefined);
    await paid(orderId, "return-1:refund");
    await paid("legacy-order", refundKey);
    expect(await read()).toEqual(["open", 10, 3]);
  });
});
