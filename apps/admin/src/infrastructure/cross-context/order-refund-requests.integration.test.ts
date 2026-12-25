import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lockOrderForStock, type Database, type TransactionClient } from "@platform/db";
import {
  createTestPrismaClient,
  ensureRlsProbeRole,
  runWithRlsEnforced,
} from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { PrismaFulfillmentOrderRepository } from "@platform/fulfillment";
import {
  PrismaInventoryAdjustmentLog,
  wireReleaseOrderUnits,
  wireRestockReturnedItems,
} from "@platform/inventory";
import { PrismaOrderRefundRequestRepository, PrismaOrderRepository } from "@platform/orders";
import { wireReturns } from "@platform/returns";
import { OrderRefundRequests } from "./order-refund-requests";
import { prismaOrderRefundRestock } from "./order-refund-restock";
import { OrderRefundSettlement } from "./order-refund-settlement";
import { PrismaOrderRefAliasReader, ReturnOrderFactsAdapter } from "./returns-order-facts.adapter";

/**
 * Wave 3b-2b: two people on the same units of one order, on a real PostgreSQL under the NOBYPASSRLS probe role. The
 * in-memory graph cannot prove the order lock; this does. Gated on `DATABASE_URL_TEST` (a throwaway database).
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const TABLES = [
  { schema: "orders", table: "orders" },
  { schema: "orders", table: "order_items" },
  { schema: "orders", table: "order_refund_requests" },
  { schema: "orders", table: "order_refund_request_lines" },
  { schema: "orders", table: "order_events" },
  { schema: "orders", table: "order_shipping_addresses" },
  { schema: "fulfillment", table: "fulfillment_orders" },
  { schema: "inventory", table: "inventory_items" },
  { schema: "inventory", table: "reservations" },
  { schema: "inventory", table: "inventory_adjustments" },
  { schema: "returns", table: "return_requests" },
  { schema: "returns", table: "return_attempts" },
  { schema: "platform", table: "outbox" },
] as const;
/** Held open between a reader's facts and its write, so without the lock the other one reads the same facts. */
const OVERLAP_MS = 300;

describe.runIf(Boolean(databaseUrl))("reserving a refund on a real database", () => {
  let prisma: Database;
  const tenantId = `tenant-itest-refund-${crypto.randomUUID().slice(0, 8)}`;
  const now = new Date("2026-12-24T10:00:00.000Z");
  const infra = {
    serializer: new InMemoryEventSerializer(),
    idGenerator: { generate: () => crypto.randomUUID() },
    clock: { now: () => now },
  };
  const inTransaction = <T>(work: (tx: unknown) => Promise<T>) =>
    runWithRlsEnforced(prisma, tenantId, TABLES, (tx) => work(tx));

  beforeAll(async () => {
    prisma = createTestPrismaClient(databaseUrl);
    await ensureRlsProbeRole(prisma, TABLES);
  });
  afterAll(async () => {
    const where = { tenantId };
    await prisma.orderRefundRequestLine.deleteMany({ where });
    await prisma.orderRefundRequest.deleteMany({ where });
    await prisma.returnAttempt.deleteMany({ where });
    await prisma.returnRequest.deleteMany({ where });
    await prisma.orderShippingAddress.deleteMany({ where });
    await prisma.orderEvent.deleteMany({ where });
    await prisma.orderItem.deleteMany({ where });
    await prisma.order.deleteMany({ where });
    await prisma.$disconnect();
  });

  function wire() {
    const unwritten = { prisma, outbox: undefined as never, context: undefined as never };
    const orders = new PrismaOrderRepository(unwritten);
    const fulfilments = new PrismaFulfillmentOrderRepository(unwritten);
    const ledger = new PrismaInventoryAdjustmentLog({ prisma });
    const requests = new PrismaOrderRefundRequestRepository({ prisma });
    const aliases = new PrismaOrderRefAliasReader();
    const lockOrder = (tx: unknown, tenant: string, orderId: string) =>
      lockOrderForStock(tx as TransactionClient, tenant, orderId);
    const returns = wireReturns({
      ...infra,
      prisma,
      orders: new ReturnOrderFactsAdapter({ lockOrder, orders, fulfilments, ledger, aliases }),
      stock: {
        preview: () => Promise.reject(new Error("create never previews")),
        apply: () => Promise.reject(new Error("create never touches stock")),
      },
      tenantUnitOfWork: { run: (_tenant, work) => inTransaction(work) },
    });
    const restock = prismaOrderRefundRestock(
      wireRestockReturnedItems({ ...infra, prisma }),
      fulfilments,
    );
    const refunds = new OrderRefundRequests({
      restock,
      settlement: new OrderRefundSettlement({
        requests,
        orders,
        fulfilments,
        ledger,
        release: wireReleaseOrderUnits({ ...infra, prisma }),
        restock,
        lockOrder,
      }),
      requests,
      orders,
      fulfilments,
      aliases,
      returns: {
        listByOrderTolerant: async (...args) => {
          const listing = await returns.repository.listByOrderTolerant(...args);
          await new Promise((resolve) => setTimeout(resolve, OVERLAP_MS));
          return listing;
        },
      },
    });
    return { returns: returns.returns, refunds };
  }

  async function seedOrder(quantity: number) {
    const [orderId, lineId] = [crypto.randomUUID(), crypto.randomUUID()];
    await prisma.order.create({
      data: {
        id: orderId,
        tenantId,
        orderNumber: `ITEST-${orderId.slice(0, 8)}`,
        customerRef: "customer-itest",
        currency: "EGP",
      },
    });
    await prisma.orderEvent.create({
      data: { id: crypto.randomUUID(), tenantId, orderId, type: "placed", occurredAt: now },
    });
    await prisma.orderShippingAddress.create({
      data: {
        orderId,
        tenantId,
        line1: "1 Main",
        city: "Cairo",
        postalCode: "11511",
        country: "EG",
      },
    });
    await prisma.orderItem.create({
      data: {
        id: lineId,
        tenantId,
        orderId,
        productRef: crypto.randomUUID(),
        name: "Item",
        unitPriceAmountMinor: 1000,
        quantity,
        sku: "SKU",
      },
    });
    return { orderId, lineId };
  }

  const reserve = (
    app: ReturnType<typeof wire>,
    { orderId, lineId }: { readonly orderId: string; readonly lineId: string },
    quantity: number,
    id: string = crypto.randomUUID(),
  ) =>
    inTransaction((tx) =>
      app.refunds.reserve(
        {
          tenantId,
          refundableMinor: 10_000,
          refunds: [],
          now,
          request: {
            id,
            orderId,
            refundKey: `${orderId}:order-refund:${id}`,
            amountMinor: 1_000,
            shippingMinor: 0,
            currency: "EGP",
            reason: null,
            notifyCustomer: true,
            actorId: "staff-1",
            createdAt: now,
            lines: [{ orderItemId: lineId, from: "unfulfilled", quantity }],
          },
        },
        tx,
      ),
    );
  const storedOf = (orderId: string) =>
    prisma.orderRefundRequest.count({ where: { tenantId, orderId } });

  it("two people choose the same last units: one is stored, the other is told what is left", async () => {
    expect.hasAssertions();
    const order = await seedOrder(3);
    const app = wire();
    const results = await Promise.all([reserve(app, order, 2), reserve(app, order, 2)]);
    expect(results.filter((result) => result.reserved)).toHaveLength(1);
    expect(results.find((result) => !result.reserved)).toMatchObject({
      reason: "quantities_changed",
      lines: [{ orderItemId: order.lineId, refunded: 2, unfulfilled: 1 }],
    });
    expect(await storedOf(order.orderId)).toBe(1);
  });

  it("one attempt pressed twice at once is stored once, and the second press gets the first one's", async () => {
    expect.hasAssertions();
    const order = await seedOrder(3);
    const app = wire();
    const id = crypto.randomUUID();
    const results = await Promise.all([reserve(app, order, 1, id), reserve(app, order, 1, id)]);
    expect(results.filter((result) => result.reserved)).toHaveLength(1);
    expect(results.find((result) => !result.reserved)).toMatchObject({
      reason: "attempt_exists",
      request: { id, state: "open" },
    });
    expect(await storedOf(order.orderId)).toBe(1);
  });

  it("a refund and a return of the same last unit: only one of them gets it", async () => {
    expect.hasAssertions();
    const order = await seedOrder(1);
    const app = wire();
    const [refund, created] = await Promise.all([
      reserve(app, order, 1),
      app.returns.create({
        tenantId,
        orderRef: order.orderId,
        items: [{ orderItemRef: order.lineId, quantity: 1, reasonCode: "defective" }],
      }),
    ]);
    expect([refund.reserved, created.status === 201].filter(Boolean)).toHaveLength(1);
    expect(created.status).toBe(refund.reserved ? 409 : 201);
  });
});
