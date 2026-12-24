import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { lockOrderForStock, type Database, type TransactionClient } from "@platform/db";
import {
  createTestPrismaClient,
  ensureRlsProbeRole,
  runWithRlsEnforced,
  runWithRlsRoleUnscoped,
} from "@platform/db/testing";
import { PrismaFulfillmentOrderRepository } from "@platform/fulfillment";
import { PrismaInventoryAdjustmentLog } from "@platform/inventory";
import { PrismaOrderRepository } from "@platform/orders";
import { PrismaOrderRefAliasReader, ReturnOrderFactsAdapter } from "./returns-order-facts.adapter";

/**
 * Wave 3b-1b-3 / T2a: the REAL {@link ReturnOrderFactsAdapter} on a real PostgreSQL — the Orders, Fulfilment and
 * Inventory-ledger reads under the NOBYPASSRLS probe role, the alias discovery, the shipment evidence and the order
 * lock (first statement, serializing). HONESTLY GATED on `DATABASE_URL_TEST` (CI's disposable Postgres; never Supabase).
 * Template: `fulfillment-order-lines.adapter.integration.test.ts`. The two-concurrent-create cases live in
 * `returns-create.integration.test.ts` (they need the create use case).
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
  { schema: "inventory", table: "inventory_adjustments" },
] as const;

describe.runIf(Boolean(databaseUrl))("ReturnOrderFactsAdapter (integration)", () => {
  let prisma: Database;
  let tenantA = "";
  let tenantB = "";

  function adapterWith(lockTimeoutMs?: number): ReturnOrderFactsAdapter {
    return new ReturnOrderFactsAdapter({
      lockOrder: (tx, tenantId, orderId) =>
        lockOrderForStock(
          tx as TransactionClient,
          tenantId,
          orderId,
          lockTimeoutMs === undefined ? {} : { lockTimeoutMs },
        ),
      // the adapter only calls `findById`: the write-side collaborators are never reached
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
  }

  beforeAll(async () => {
    prisma = createTestPrismaClient(databaseUrl);
    await ensureRlsProbeRole(prisma, TABLES);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(() => {
    expect.hasAssertions();
    const run = crypto.randomUUID();
    tenantA = `tenant-itest-facts-a-${run}`;
    tenantB = `tenant-itest-facts-b-${run}`;
  });

  interface Seeded {
    readonly orderId: string;
    readonly lines: readonly {
      id: string;
      productRef: string;
      variantRef: string | null;
      quantity: number;
    }[];
  }

  async function seedOrder(
    tenantId: string,
    events: readonly string[] = ["placed"],
  ): Promise<Seeded> {
    const orderId = crypto.randomUUID();
    await prisma.order.create({
      data: {
        id: orderId,
        tenantId,
        orderNumber: `ITEST-${orderId.slice(0, 8)}`,
        customerRef: "customer-itest",
        currency: "EGP",
      },
    });
    let at = Date.parse("2026-01-01T00:00:00.000Z");
    for (const type of events) {
      await prisma.orderEvent.create({
        data: {
          id: crypto.randomUUID(),
          tenantId,
          orderId,
          type,
          occurredAt: new Date((at += 1000)),
        },
      });
    }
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
    const lines = [
      {
        id: crypto.randomUUID(),
        productRef: crypto.randomUUID(),
        variantRef: crypto.randomUUID(),
        quantity: 3,
      },
      { id: crypto.randomUUID(), productRef: crypto.randomUUID(), variantRef: null, quantity: 2 },
    ];
    for (const line of lines) {
      await prisma.orderItem.create({
        data: {
          id: line.id,
          tenantId,
          orderId,
          productRef: line.productRef,
          name: "Item",
          unitPriceAmountMinor: 1000,
          quantity: line.quantity,
          variantRef: line.variantRef,
          sku: "SKU",
        },
      });
    }
    return { orderId, lines };
  }

  async function seedFulfilment(
    tenantId: string,
    orderRef: string,
    options: { status?: string; dispatchedAt?: Date } = {},
  ): Promise<string> {
    const id = crypto.randomUUID();
    await prisma.fulfillmentOrder.create({
      data: {
        id,
        tenantId,
        orderRef,
        items: [],
        status: options.status ?? "confirmed",
        dispatchedAt: options.dispatchedAt,
      },
    });
    return id;
  }

  async function seedShipmentRow(
    tenantId: string,
    orderRef: string,
    fulfilmentId: string,
  ): Promise<void> {
    await prisma.inventoryAdjustment.create({
      data: {
        id: crypto.randomUUID(),
        tenantId,
        itemId: crypto.randomUUID(),
        productRef: crypto.randomUUID(),
        warehouseId: "warehouse-1",
        kind: "order_shipment",
        reason: "correction",
        delta: -1,
        onHandAfter: 4,
        reservedAfter: 0,
        orderRef,
        fulfillmentOrderId: fulfilmentId,
      },
    });
  }

  const asTenant = <T>(tenantId: string, fn: (tx: TransactionClient) => Promise<T>): Promise<T> =>
    runWithRlsEnforced(prisma, tenantId, TABLES, fn);

  it("reads the order's lines, history, alias spellings and shipment evidence as one set of facts under the tenant policy", async () => {
    const order = await seedOrder(tenantA);
    const upper = order.orderId.toUpperCase();
    await seedFulfilment(tenantA, upper, {
      status: "shipment_dispatched",
      dispatchedAt: new Date(),
    });
    await seedFulfilment(tenantA, order.orderId);

    const facts = await asTenant(tenantA, (tx) =>
      adapterWith().lockAndReadInTx(` ${upper} `, tenantA, tx),
    );

    expect(facts?.canonicalRef).toBe(order.orderId);
    expect(facts?.cancelled).toBe(false);
    expect(facts?.open).toBe(true);
    expect(facts?.hasShipmentEvidence).toBe(true);
    expect(facts?.orderRefAliases).toEqual(expect.arrayContaining([order.orderId, upper]));
    expect(facts?.orderRefAliases[0]).toBe(order.orderId);
    expect(
      [...(facts?.lines ?? [])].sort((a, b) => a.orderItemRef.localeCompare(b.orderItemRef)),
    ).toEqual(
      order.lines
        .map((l) => ({
          orderItemRef: l.id,
          productRef: l.productRef,
          variantRef: l.variantRef,
          quantity: l.quantity,
        }))
        .sort((a, b) => a.orderItemRef.localeCompare(b.orderItemRef)),
    );
  });

  it("another tenant's order, an unknown order and a non-UUID all answer null (also under the other tenant's scope)", async () => {
    const order = await seedOrder(tenantA);
    const adapter = adapterWith();
    const asB = await asTenant(tenantB, (tx) =>
      adapter.lockAndReadInTx(order.orderId, tenantB, tx),
    );
    // The mismatched predicate (A's tenant named inside B's transaction) is exercised WITHOUT the lock: the shared lock
    // helper re-scopes the transaction to the tenant it is given (`setTenantScope` first), so locking with A's id inside
    // B's transaction would simply run as A. `readInTx` never re-scopes: the scope must stay B and the read must see nothing.
    const bClaimsA = await asTenant(tenantB, async (tx) => {
      const facts = await adapter.readInTx(order.orderId, tenantA, tx);
      const scope = await tx.$queryRaw<
        { t: string }[]
      >`SELECT current_setting('app.tenant_id', true) AS t`;
      expect(scope[0]?.t).toBe(tenantB);
      return facts;
    });
    const unknown = await asTenant(tenantA, (tx) =>
      adapter.lockAndReadInTx(crypto.randomUUID(), tenantA, tx),
    );
    const free = await asTenant(tenantA, (tx) => adapter.lockAndReadInTx("order-1", tenantA, tx));
    const read = await asTenant(tenantB, (tx) => adapter.readInTx(order.orderId, tenantB, tx));
    expect([asB, bClaimsA, unknown, free, read]).toEqual([null, null, null, null, null]);
  });

  it("evidence comes from the ledger alone for a cancelled order; a closed legacy order with nothing recorded has none; a foreign tenant's deduction never counts", async () => {
    const cancelled = await seedOrder(tenantA, ["placed", "cancelled", "closed"]);
    const closed = await seedOrder(tenantA, ["placed", "closed"]);
    const foreignOnly = await seedOrder(tenantA, ["placed", "closed"]);
    const fulfilmentId = await seedFulfilment(tenantA, cancelled.orderId);
    await seedShipmentRow(tenantA, cancelled.orderId, fulfilmentId);
    await seedShipmentRow(
      tenantB,
      foreignOnly.orderId,
      await seedFulfilment(tenantB, foreignOnly.orderId),
    );
    const adapter = adapterWith();

    const [c, l, f] = await Promise.all(
      [cancelled, closed, foreignOnly].map((o) =>
        asTenant(tenantA, (tx) => adapter.lockAndReadInTx(o.orderId, tenantA, tx)),
      ),
    );

    expect(c).toMatchObject({ cancelled: true, open: false, hasShipmentEvidence: true });
    expect(l).toMatchObject({ cancelled: false, open: false, hasShipmentEvidence: false });
    expect(f?.hasShipmentEvidence).toBe(false);
  });

  it("the order lock is taken FIRST and serializes: a second transaction waits (and times out as a retryable 55P03) until the first commits", async () => {
    const order = await seedOrder(tenantA);
    let releaseFirst: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let firstLocked: () => void = () => undefined;
    const locked = new Promise<void>((resolve) => {
      firstLocked = resolve;
    });

    const first = runWithRlsRoleUnscoped(
      prisma,
      TABLES,
      async (tx) => {
        // the tx starts WITHOUT a tenant scope: the adapter's lock helper must scope it itself, as its first statement
        const facts = await adapterWith().lockAndReadInTx(order.orderId, tenantA, tx);
        firstLocked();
        await held;
        return facts;
      },
      { timeoutMs: 30_000, maxWaitMs: 30_000 },
    );
    await locked;
    const second = await runWithRlsRoleUnscoped(
      prisma,
      TABLES,
      (tx) => adapterWith(300).lockAndReadInTx(order.orderId, tenantA, tx),
      { timeoutMs: 30_000, maxWaitMs: 30_000 },
    ).then(
      () => undefined,
      (error: unknown) => error as { message?: string; code?: string; meta?: { code?: string } },
    );
    expect(second).toBeDefined();
    expect(`${second?.code ?? ""} ${second?.meta?.code ?? ""} ${second?.message ?? ""}`).toMatch(
      /55P03|lock timeout/i,
    );

    releaseFirst();
    expect((await first)?.canonicalRef).toBe(order.orderId);
    const third = await runWithRlsRoleUnscoped(
      prisma,
      TABLES,
      (tx) => adapterWith(300).lockAndReadInTx(order.orderId, tenantA, tx),
      { timeoutMs: 30_000, maxWaitMs: 30_000 },
    );
    expect(third?.canonicalRef).toBe(order.orderId);
  });
});
