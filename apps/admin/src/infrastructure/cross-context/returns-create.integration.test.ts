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
  { schema: "orders", table: "order_refund_requests" },
  { schema: "orders", table: "order_refund_request_lines" },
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

  function factsAdapter(): ReturnOrderFactsAdapter {
    return new ReturnOrderFactsAdapter({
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
  }

  function wire() {
    const orders = factsAdapter();
    return wireReturns({
      prisma,
      serializer: new InMemoryEventSerializer(),
      idGenerator: { generate: () => crypto.randomUUID() },
      clock: { now: () => new Date() },
      orders,
      // a Prisma graph needs a stock port to boot; these cases only create returns, so it must never be reached
      stock: {
        preview: () => Promise.reject(new Error("create never previews")),
        apply: () => Promise.reject(new Error("create never touches stock")),
      },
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

  /** A bounded two-party barrier: releases both waiters once both arrive, rejects (never hangs) after `timeoutMs`. */
  class Barrier {
    arrivals = 0;
    private readonly release: (() => void)[] = [];
    constructor(
      private readonly parties: number,
      private readonly timeoutMs: number,
    ) {}
    wait(): Promise<void> {
      this.arrivals += 1;
      if (this.arrivals >= this.parties) {
        for (const resolve of this.release) resolve();
        return Promise.resolve();
      }
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () =>
            reject(new Error(`barrier timed out with ${this.arrivals}/${this.parties} arrivals`)),
          this.timeoutMs,
        );
        this.release.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  it("two ORDERS of one tenant racing the same key, over HTTP-level responses: both miss the key, one insert wins the unique index (201), the loser re-reads on a fresh transaction and answers 409 RETURN_SUBMISSION_CONFLICT naming the winner", async () => {
    expect.hasAssertions();
    const first = await seedOrder(3);
    const second = await seedOrder(3);
    const key = `key-race-${crypto.randomUUID()}`;
    const barrier = new Barrier(2, 20_000);

    interface Probe {
      lookups: number;
      saves: number;
      savedId: string | undefined;
      readonly lookupTxs: unknown[];
    }
    /**
     * One full `wire()` graph per contestant: its own repository instance is the one its controller holds
     * (`WiredReturns.repository`), so instrumenting it IN PLACE (bound originals) paces/observes the real create path
     * end to end — controller, use case, order lock, real inserts against the real unique index.
     */
    const contestant = (order: { orderId: string; lineId: string }) => {
      const app = wire();
      const repo = app.repository;
      const probe: Probe = { lookups: 0, saves: 0, savedId: undefined, lookupTxs: [] };
      const findOriginal = repo.findBySubmissionKey.bind(repo);
      const saveOriginal = repo.save.bind(repo);
      repo.findBySubmissionKey = async (...args) => {
        const found = await findOriginal(...args);
        probe.lookups += 1;
        probe.lookupTxs.push(args[2]);
        if (probe.lookups === 1) {
          // initial miss: wait until BOTH requests have read "no such key", then let either insert
          expect(found).toBeNull();
          await barrier.wait();
        }
        return found;
      };
      repo.save = (...args) => {
        probe.saves += 1;
        probe.savedId = args[0].id.toString();
        return saveOriginal(...args);
      };
      return { probe, create: () => app.returns.create(body(order.orderId, order.lineId, 1, key)) };
    };

    const a = contestant(first);
    const b = contestant(second);
    const [ra, rb] = await Promise.all([a.create(), b.create()]);

    expect(barrier.arrivals).toBe(2); // both really read the key as missing before either inserted
    expect([ra.status, rb.status].sort()).toEqual([201, 409]);
    const won = ra.status === 201 ? { response: ra, side: a } : { response: rb, side: b };
    const lost = ra.status === 201 ? { response: rb, side: b } : { response: ra, side: a };
    const winnerId = won.side.probe.savedId;
    const loserId = lost.side.probe.savedId;
    expect(winnerId).toBeDefined();
    expect(loserId).toBeDefined();
    expect(winnerId).not.toBe(loserId);
    expect(won.response.body).toMatchObject({ returnId: winnerId, replay: false });
    expect(lost.response.body).toMatchObject({
      code: "RETURN_SUBMISSION_CONFLICT",
      details: { returnId: winnerId },
    });

    // the loser attempted ONE insert (it collided), then re-read the key on a FRESH transaction
    expect(lost.side.probe.saves).toBe(1);
    expect(lost.side.probe.lookups).toBe(2);
    expect(lost.side.probe.lookupTxs[0]).not.toBe(lost.side.probe.lookupTxs[1]);
    expect(won.side.probe.saves).toBe(1);

    // exactly one request holds the key; nothing of the loser was written anywhere
    expect(await prisma.returnRequest.count({ where: { tenantId, submissionKey: key } })).toBe(1);
    expect(await prisma.returnRequest.count({ where: { tenantId, id: loserId } })).toBe(0);
    expect(await prisma.returnAttempt.count({ where: { tenantId, returnId: loserId } })).toBe(0);
    // Creating a return emits no domain event (unchanged since before this wave: `ReturnRequest.create` raises none,
    // `returns.request.requested` is declared but never emitted), so neither side may have an outbox row. A loser
    // write would show up as its row or attempt above; this pins that the create path stays outbox-free.
    expect(await prisma.outboxEntry.count({ where: { tenantId, key: loserId } })).toBe(0);
    expect(await prisma.outboxEntry.count({ where: { tenantId, key: winnerId } })).toBe(0);
  });
});
