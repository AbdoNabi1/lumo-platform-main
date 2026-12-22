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
import {
  CreateReturnRequest,
  ReturnRefusalError,
  wireReturns,
  type ReturnRequestRepository,
} from "@platform/returns";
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

  /** every run: one tenant-scoped RLS-enforced transaction, as production */
  const rlsUnitOfWork = {
    run: <T>(tenant: string, work: (tx: unknown) => Promise<T>): Promise<T> =>
      runWithRlsEnforced(prisma, tenant, TABLES, (tx) => work(tx)),
  };

  function wire() {
    const orders = factsAdapter();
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

  it("two ORDERS of one tenant racing the same key: both miss the key, one insert wins the unique index, the loser re-reads on a fresh transaction and is told 409 RETURN_SUBMISSION_CONFLICT naming the winner", async () => {
    expect.hasAssertions();
    const first = await seedOrder(3);
    const second = await seedOrder(3);
    const key = `key-race-${crypto.randomUUID()}`;
    const barrier = new Barrier(2, 20_000);

    interface Probe {
      lookups: number;
      saves: number;
      readonly lookupTxs: unknown[];
    }
    const makeRequest = (order: { orderId: string; lineId: string }, returnId: string) => {
      const probe: Probe = { lookups: 0, saves: 0, lookupTxs: [] };
      // REAL repository (real inserts against the real unique index) exactly as the controller wires it; only the two
      // seams below observe/pace it
      const real: ReturnRequestRepository = wire().repository;
      const paced = Object.assign(Object.create(real) as ReturnRequestRepository, {
        findBySubmissionKey: async (
          ...args: Parameters<ReturnRequestRepository["findBySubmissionKey"]>
        ) => {
          const found = await real.findBySubmissionKey(...args);
          probe.lookups += 1;
          probe.lookupTxs.push(args[2]);
          if (probe.lookups === 1) {
            // initial miss: wait until BOTH requests have read "no such key", then let either insert
            expect(found).toBeNull();
            await barrier.wait();
          }
          return found;
        },
        save: (...args: Parameters<ReturnRequestRepository["save"]>) => {
          probe.saves += 1;
          return real.save(...args);
        },
      });
      const useCase = new CreateReturnRequest({
        returns: paced,
        unitOfWork: rlsUnitOfWork,
        orders: factsAdapter(),
        idGenerator: { generate: () => returnId },
        clock: { now: () => new Date() },
      });
      return {
        probe,
        returnId,
        run: () =>
          useCase.execute({
            tenantId,
            orderRef: order.orderId,
            submissionKey: key,
            items: [{ orderItemRef: order.lineId, quantity: 1, reasonCode: "defective" }],
          }),
      };
    };

    const a = makeRequest(first, crypto.randomUUID());
    const b = makeRequest(second, crypto.randomUUID());
    const [ra, rb] = await Promise.all([a.run(), b.run()]);

    expect(barrier.arrivals).toBe(2); // both really read the key as missing before either inserted
    const outcomes = [
      { request: a, result: ra },
      { request: b, result: rb },
    ];
    const winner = outcomes.find((o) => o.result.ok);
    const loser = outcomes.find((o) => !o.result.ok);
    expect(winner).toBeDefined();
    expect(loser).toBeDefined();
    if (winner === undefined || loser === undefined) return;
    expect(winner.result.ok && winner.result.value).toMatchObject({
      returnId: winner.request.returnId,
      replay: false,
    });
    const refusal = !loser.result.ok ? loser.result.error : undefined;
    expect(refusal).toBeInstanceOf(ReturnRefusalError);
    expect(refusal instanceof ReturnRefusalError && refusal.refusalCode).toBe(
      "RETURN_SUBMISSION_CONFLICT",
    );
    expect(refusal instanceof ReturnRefusalError && refusal.details).toEqual({
      returnId: winner.request.returnId,
    });

    // the loser attempted ONE insert (it collided), then re-read the key on a FRESH transaction
    expect(loser.request.probe.saves).toBe(1);
    expect(loser.request.probe.lookups).toBe(2);
    expect(loser.request.probe.lookupTxs[0]).not.toBe(loser.request.probe.lookupTxs[1]);
    expect(winner.request.probe.saves).toBe(1);

    // exactly one request holds the key; nothing of the loser was written anywhere
    expect(await prisma.returnRequest.count({ where: { tenantId, submissionKey: key } })).toBe(1);
    expect(
      await prisma.returnRequest.count({ where: { tenantId, id: loser.request.returnId } }),
    ).toBe(0);
    expect(
      await prisma.returnAttempt.count({ where: { tenantId, returnId: loser.request.returnId } }),
    ).toBe(0);
    expect(
      await prisma.outboxEntry.count({ where: { tenantId, key: loser.request.returnId } }),
    ).toBe(0);
    expect(
      await prisma.outboxEntry.count({ where: { tenantId, key: winner.request.returnId } }),
    ).toBeGreaterThan(0);
  });
});
