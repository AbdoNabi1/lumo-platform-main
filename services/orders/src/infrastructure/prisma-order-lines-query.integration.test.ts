import { beforeEach, describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, PrismaUnitOfWork } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { placeOrderWithLines } from "../testing/order-lines-fixture";
import { OrderEventTranslator } from "./order-event-translator";
import { refundRequest } from "../testing/order-refund-request-fixture";
import { PrismaOrderRefundRequestRepository } from "./prisma-order-refund-request-repository";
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
  { schema: "orders", table: "order_refund_requests" },
  { schema: "orders", table: "order_refund_request_lines" },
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

  it("every read is net of open and paid refunds of this tenant, and a void one gives the units back", async () => {
    const ctx = wire();
    const requests = new PrismaOrderRefundRequestRepository({ prisma: ctx.prisma });
    const [tenantId, other] = [crypto.randomUUID(), crypto.randomUUID()];
    const [lineA, lineB] = [crypto.randomUUID(), crypto.randomUUID()];
    const orderId = await place(ctx, tenantId, [
      { id: lineA, productRef: "p-1", quantity: 5 },
      { id: lineB, productRef: "p-2", quantity: 1 },
    ]);
    const untouched = await place(ctx, tenantId, [
      { id: crypto.randomUUID(), productRef: "p-1", quantity: 2 },
    ]);
    const take = async (shop: string, unfulfilledA: number, lineBToo: boolean) => {
      const requestId = crypto.randomUUID();
      const lines = [
        { orderItemId: lineA, from: "unfulfilled", quantity: unfulfilledA, amountMinor: 1 },
        { orderItemId: lineA, from: "fulfilled", quantity: 1, amountMinor: 1 },
        ...(lineBToo
          ? [{ orderItemId: lineB, from: "unfulfilled", quantity: 1, amountMinor: 1 } as const]
          : []),
      ] as const;
      await ctx.unitOfWork.run((tx) =>
        requests.insertIfAbsent(
          refundRequest(1, { id: requestId, orderId, refundKey: requestId, lines }),
          shop,
          tx,
        ),
      );
      return requestId;
    };
    const settle = (requestId: string, to: "done" | "void") =>
      ctx.unitOfWork.run((tx) => requests.settle(requestId, to, new Date(0), tenantId, tx));
    const read = async () => {
      const items = (await ctx.repository.findById(orderId, tenantId))?.items ?? [];
      const listed = (await ctx.repository.list({}, tenantId)).items.find(
        (order) => order.id.toString() === orderId,
      );
      const byLine = (all: typeof items) =>
        [lineA, lineB].map((ref) => {
          const item = all.find((one) => one.id.toString() === ref);
          return [item?.quantity, item?.netQuantity, item?.returnableQuantity];
        });
      expect(byLine(listed?.items ?? [])).toEqual(byLine(items));
      const lines = (await ctx.repository.linesOfOrders([orderId, untouched], tenantId)).get(
        orderId,
      );
      return {
        items: byLine(items),
        lines: Object.fromEntries((lines ?? []).map((l) => [l.orderItemRef, l.quantity])),
      };
    };

    await take(other, 4, true); // another shop's rows that name this order change nothing here
    expect(await read()).toEqual({
      items: [
        [5, 5, 5],
        [1, 1, 1],
      ],
      lines: { [lineA]: 5, [lineB]: 1 },
    });

    await settle(await take(tenantId, 1, false), "done");
    const open = await take(tenantId, 2, true);
    expect(await read()).toEqual({
      items: [
        [5, 2, 0],
        [1, 0, 0],
      ],
      lines: { [lineA]: 2 },
    });

    await settle(open, "void");
    expect(await read()).toEqual({
      items: [
        [5, 4, 3],
        [1, 1, 1],
      ],
      lines: { [lineA]: 4, [lineB]: 1 },
    });

    await take(tenantId, 4, true);
    const all = await ctx.repository.linesOfOrders([orderId, untouched], tenantId);
    expect(all.get(orderId)).toEqual([]);
    expect(all.get(untouched)).toHaveLength(1);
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
