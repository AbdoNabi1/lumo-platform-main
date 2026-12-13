import { beforeEach, describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, PrismaUnitOfWork } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { placeOrderWithLines } from "../testing/order-lines-fixture";
import { OrderEventTranslator } from "./order-event-translator";
import { PrismaOrderRepository } from "./prisma-order-repository";

/**
 * Wave 3b-1b-2 T2-A — real PostgreSQL coverage of `PrismaOrderRepository.linesOfOrders` (Home's
 * batched lines-by-ids read): two tenants, ids of another tenant answer nothing (explicit tenant
 * filter AND a role that really enforces RLS), a 500-id chunk, and reuse of a caller's transaction.
 *
 *   DATABASE_URL_TEST=postgresql://lumo:***@localhost:5432/lumo_test pnpm --filter @platform/orders test
 *
 * Skipped without `DATABASE_URL_TEST`; CI's db-integration job runs it (and the count must be non-zero).
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

const TABLES = [
  { schema: "orders", table: "orders" },
  { schema: "orders", table: "order_items" },
] as const;

beforeEach(() => {
  expect.hasAssertions();
});

describe.runIf(Boolean(databaseUrl))("PrismaOrderRepository.linesOfOrders (integration)", () => {
  const clock: Clock = { now: () => new Date("2026-12-13T00:00:00.000Z") };
  const ids: IdGenerator = { generate: () => crypto.randomUUID() };

  function wire() {
    const prisma = createTestPrismaClient(databaseUrl);
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(prisma),
      translator: new OrderEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "orders",
    });
    const repository = new PrismaOrderRepository({
      prisma,
      outbox,
      context: rootEventContext(ids),
    });
    return { prisma, repository, unitOfWork: new PrismaUnitOfWork(prisma) };
  }

  type Ctx = ReturnType<typeof wire>;

  async function place(
    ctx: Ctx,
    tenantId: string,
    lines: { id: string; productRef: string; quantity: number; variantRef?: string }[],
  ): Promise<string> {
    const orderId = crypto.randomUUID();
    const order = placeOrderWithLines(
      orderId,
      `ORD-${crypto.randomUUID()}`,
      lines,
      crypto.randomUUID(),
    );
    await ctx.unitOfWork.run(async (tx) => ctx.repository.save(order, tenantId, tx));
    return orderId;
  }

  it("returns every line of every requested order of the tenant, grouped per order", async () => {
    const ctx = wire();
    const tenantId = crypto.randomUUID();
    const lineA = crypto.randomUUID();
    const lineB = crypto.randomUUID();
    const lineC = crypto.randomUUID();
    const productA = crypto.randomUUID();
    const first = await place(ctx, tenantId, [
      { id: lineA, productRef: productA, quantity: 5, variantRef: "variant-1" },
      { id: lineB, productRef: crypto.randomUUID(), quantity: 2 },
    ]);
    const second = await place(ctx, tenantId, [{ id: lineC, productRef: productA, quantity: 1 }]);
    const unrelated = await place(ctx, tenantId, [
      { id: crypto.randomUUID(), productRef: productA, quantity: 9 },
    ]);

    const found = await ctx.repository.linesOfOrders([first, second, second], tenantId);

    expect(found.has(unrelated)).toBe(false);
    expect([...found.keys()].sort()).toEqual([first, second].sort());
    const ofFirst = [...(found.get(first) ?? [])].sort((a, b) =>
      a.orderItemRef.localeCompare(b.orderItemRef),
    );
    expect(ofFirst).toEqual(
      [
        { orderItemRef: lineA, productRef: productA, variantRef: "variant-1", quantity: 5 },
        {
          orderItemRef: lineB,
          productRef: expect.any(String) as string,
          variantRef: null,
          quantity: 2,
        },
      ].sort((a, b) => a.orderItemRef.localeCompare(b.orderItemRef)),
    );
    expect(found.get(second)).toEqual([
      { orderItemRef: lineC, productRef: productA, variantRef: null, quantity: 1 },
    ]);
    await ctx.prisma.$disconnect();
  });

  it("another tenant's order ids answer nothing, with and without a role that enforces RLS", async () => {
    const ctx = wire();
    const tenantA = crypto.randomUUID();
    const tenantB = crypto.randomUUID();
    const mine = await place(ctx, tenantA, [
      { id: crypto.randomUUID(), productRef: crypto.randomUUID(), quantity: 3 },
    ]);
    const theirs = await place(ctx, tenantB, [
      { id: crypto.randomUUID(), productRef: crypto.randomUUID(), quantity: 4 },
    ]);

    const explicit = await ctx.repository.linesOfOrders([mine, theirs], tenantA);
    const asA = await runWithRlsEnforced(ctx.prisma, tenantA, TABLES, (tx) =>
      ctx.repository.linesOfOrders([mine, theirs], tenantA, tx),
    );
    // Scoped as B but asking for A's order by A's tenant id: the policy hides the rows.
    const bAskingForA = await runWithRlsEnforced(ctx.prisma, tenantB, TABLES, (tx) =>
      ctx.repository.linesOfOrders([mine], tenantA, tx),
    );

    expect([...explicit.keys()]).toEqual([mine]);
    expect([...asA.keys()]).toEqual([mine]);
    expect(bAskingForA.size).toBe(0);
    await ctx.prisma.$disconnect();
  });

  it("empty input and non-uuid ids never reach the database and never fail the batch", async () => {
    const ctx = wire();
    const tenantId = crypto.randomUUID();
    const order = await place(ctx, tenantId, [
      { id: crypto.randomUUID(), productRef: crypto.randomUUID(), quantity: 1 },
    ]);

    expect((await ctx.repository.linesOfOrders([], tenantId)).size).toBe(0);
    const found = await ctx.repository.linesOfOrders(["not-a-uuid", order], tenantId);

    expect([...found.keys()]).toEqual([order]);
    await ctx.prisma.$disconnect();
  });

  it("answers a Home-sized chunk of 500 order ids in one call, and reuses a caller's transaction", async () => {
    const ctx = wire();
    const tenantId = crypto.randomUUID();
    const placed = await place(ctx, tenantId, [
      { id: crypto.randomUUID(), productRef: crypto.randomUUID(), quantity: 1 },
    ]);
    const chunk = [placed, ...Array.from({ length: 499 }, () => crypto.randomUUID())];

    const direct = await ctx.repository.linesOfOrders(chunk, tenantId);
    const inTx = await ctx.unitOfWork.run(async (tx) =>
      ctx.repository.linesOfOrders(chunk, tenantId, tx),
    );

    expect(chunk).toHaveLength(500);
    expect([...direct.keys()]).toEqual([placed]);
    expect([...inTx.keys()]).toEqual([placed]);
    await ctx.prisma.$disconnect();
  });
});
