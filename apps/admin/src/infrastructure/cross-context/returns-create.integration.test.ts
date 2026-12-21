import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { lockOrderForStock, type Database, type TransactionClient } from "@platform/db";
import {
  createTestPrismaClient,
  ensureRlsProbeRole,
  runWithRlsEnforced,
} from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { PrismaFulfillmentOrderRepository } from "@platform/fulfillment";
import { PrismaInventoryAdjustmentLog } from "@platform/inventory";
import { PrismaOrderRepository } from "@platform/orders";
import { wireReturns } from "@platform/returns";
import { PrismaOrderRefAliasReader, ReturnOrderFactsAdapter } from "./returns-order-facts.adapter";

/**
 * Wave 3b-1b-3 / T2a: REAL concurrent creates through the whole Returns create path (order lock → facts → capacity →
 * keyed replay → save) on a real PostgreSQL under the NOBYPASSRLS probe role. HONESTLY GATED on `DATABASE_URL_TEST`
 * (CI's disposable Postgres; never Supabase). The in-memory graph cannot prove the lock; this is the proof.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const TABLES = [
  { schema: "orders", table: "orders" },
  { schema: "orders", table: "order_items" },
  { schema: "orders", table: "order_events" },
  { schema: "orders", table: "order_shipping_addresses" },
  { schema: "fulfillment", table: "fulfillment_orders" },
  { schema: "inventory", table: "inventory_adjustments" },
  { schema: "returns", table: "return_requests" },
  { schema: "returns", table: "return_attempts" },
  { schema: "platform", table: "outbox" },
] as const;

describe.runIf(Boolean(databaseUrl))("create return on a real database (concurrency)", () => {
  let prisma: Database;
  const tenantId = `tenant-itest-create-${crypto.randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    prisma = createTestPrismaClient(databaseUrl);
    await ensureRlsProbeRole(prisma, TABLES);
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });

  function wire() {
    const orders = new ReturnOrderFactsAdapter({
      lockOrder: (tx, tenant, orderId) =>
        lockOrderForStock(tx as TransactionClient, tenant, orderId),
      orders: new PrismaOrderRepository({
        prisma,
        outbox: undefined as never,
        context: undefined as never,
      }),
      fulfilments: new PrismaFulfillmentOrderRepository({
        prisma,
        outbox: undefined as never,
        context: undefined as never,
      } as never),
      ledger: new PrismaInventoryAdjustmentLog({ prisma }),
      aliases: new PrismaOrderRefAliasReader(),
    });
    return wireReturns({
      prisma,
      serializer: new InMemoryEventSerializer(),
      idGenerator: { generate: () => crypto.randomUUID() },
      clock: { now: () => new Date() },
      orders,
      // every run: one tenant-scoped RLS-enforced transaction, as production
      tenantUnitOfWork: {
        run: (tenant, work) => runWithRlsEnforced(prisma, tenant, TABLES, (tx) => work(tx)),
      },
    });
  }

  async function seedOrder(quantity: number): Promise<{ orderId: string; lineId: string }> {
    const orderId = crypto.randomUUID();
    const lineId = crypto.randomUUID();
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
      data: { id: crypto.randomUUID(), tenantId, orderId, type: "placed", occurredAt: new Date() },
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

  const body = (orderId: string, lineId: string, quantity: number, key?: string) => ({
    tenantId,
    orderRef: orderId,
    items: [{ orderItemRef: lineId, quantity, reasonCode: "defective" }],
    ...(key === undefined ? {} : { submissionKey: key }),
  });

  it("two concurrent creates for the last unit: exactly one 201 and one 409 RETURN_QUANTITY_EXCEEDED with available 0", async () => {
    expect.hasAssertions();
    const { orderId, lineId } = await seedOrder(1);
    const app = wire();
    const [a, b] = await Promise.all([
      app.returns.create(body(orderId, lineId, 1)),
      app.returns.create(body(orderId, lineId, 1)),
    ]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual([201, 409]);
    const refused = a.status === 409 ? a : b;
    expect(refused.body).toMatchObject({
      code: "RETURN_QUANTITY_EXCEEDED",
      details: { lines: [{ orderItemRef: lineId, requested: 1, available: 0 }] },
    });
    const listed = await app.returns.listByOrder({ tenantId, orderRef: orderId });
    expect((listed.body as { returns: unknown[] }).returns).toHaveLength(1);
  });

  it("the same key sent concurrently creates ONE return and answers the other as a replay (200, same id)", async () => {
    expect.hasAssertions();
    const { orderId, lineId } = await seedOrder(5);
    const app = wire();
    const key = `key-${crypto.randomUUID()}`;
    const [a, b] = await Promise.all([
      app.returns.create(body(orderId, lineId, 2, key)),
      app.returns.create(body(orderId, lineId, 2, key)),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect((a.body as { returnId: string }).returnId).toBe(
      (b.body as { returnId: string }).returnId,
    );
    const listed = await app.returns.listByOrder({ tenantId, orderRef: orderId });
    expect((listed.body as { returns: unknown[] }).returns).toHaveLength(1);
  });
});
