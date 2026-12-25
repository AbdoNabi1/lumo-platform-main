import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaOutboxStore, PrismaUnitOfWork } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { OrderEventTranslator } from "./order-event-translator";
import {
  buildListFixture,
  REFUND_FIXTURE,
  type ListFixtureKey,
  type ListFixtureOrder,
} from "./order-list-fixture";
import { PrismaOrderRepository } from "./prisma-order-repository";
import { PrismaSalesSummaryQuery } from "./prisma-sales-summary-query";

/**
 * Wave 3b-1a: the sales summary's net-of-refunds SQL on real Postgres (CI `db-integration` only; the
 * suite is skipped without `DATABASE_URL_TEST`, never faked). Two shops share the same fixture shape;
 * a refund row of one shop must never move the other shop's figure. Only COMPLETED refunds are rows in
 * `orders.order_refunds`, so a failed or pending Payments refund cannot appear here by construction.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

describe.runIf(Boolean(databaseUrl))("PrismaSalesSummaryQuery net sales (integration)", () => {
  const runPrefix = crypto.randomUUID().slice(0, 8);
  const tenantA = `tenant-sales-a-${runPrefix}`;
  const tenantB = `tenant-sales-b-${runPrefix}`;
  let n = 0;
  const nextId = () => `${runPrefix}-0000-7000-8000-${(n++).toString().padStart(12, "0")}`;
  let prisma: ReturnType<typeof createTestPrismaClient>;
  let sales: PrismaSalesSummaryQuery;
  let fixtureA: readonly ListFixtureOrder[];
  let fixtureB: readonly ListFixtureOrder[];
  const idIn = (fixture: readonly ListFixtureOrder[], key: ListFixtureKey) => {
    const found = fixture.find((entry) => entry.key === key);
    if (found === undefined) throw new Error(`no fixture order ${key}`);
    return found.order.id.toString();
  };
  const RANGE = { from: "2026-09-30", to: "2026-10-20", timezone: "UTC", currency: "EGP" } as const;

  beforeAll(async () => {
    prisma = createTestPrismaClient(databaseUrl);
    sales = new PrismaSalesSummaryQuery({ prisma });
    const repository = new PrismaOrderRepository({
      prisma,
      outbox: new OutboxWriter({
        store: new PrismaOutboxStore(prisma),
        translator: new OrderEventTranslator(),
        serializer: new InMemoryEventSerializer(),
        clock: { now: () => new Date() },
        producer: "orders",
      }),
      context: rootEventContext({ generate: nextId }),
    });
    const unitOfWork = new PrismaUnitOfWork(prisma);
    fixtureA = buildListFixture(nextId);
    fixtureB = buildListFixture(nextId);
    for (const { order } of fixtureA)
      await unitOfWork.run((tx) => repository.save(order, tenantA, tx));
    for (const { order } of fixtureB)
      await unitOfWork.run((tx) => repository.save(order, tenantB, tx));
    // The sales SQL buckets orders by `orders.created_at`, which the repository never writes (the column
    // defaults to the database's now()), so a saved fixture lands on the CI run's date, far outside the
    // fixture's 2026-10 range. Production stamps `created_at` at placement (≈ the entry event), so
    // the fixture states the same fact: created_at = the order's first event time.
    for (const [tenantId, fixture] of [
      [tenantA, fixtureA],
      [tenantB, fixtureB],
    ] as const) {
      for (const { order } of fixture) {
        const placedAt = order.history[0]?.occurredAt;
        if (placedAt === undefined) throw new Error("fixture order without history");
        await prisma.order.updateMany({
          where: { id: order.id.toString(), tenantId },
          data: { createdAt: placedAt },
        });
      }
    }
    await prisma.orderRefund.createMany({
      data: [
        ...(Object.entries(REFUND_FIXTURE) as [ListFixtureKey, number][]).map(
          ([key, amountMinor]) => ({
            id: nextId(),
            tenantId: tenantA,
            orderId: idIn(fixtureA, key),
            source: "payments_route",
            amountMinor,
            currency: "EGP",
            refundedAt: new Date(),
          }),
        ),
        // Shop B: a partial refund, a refund that exceeds the total (floors at 0), and a row that
        // names SHOP A's order id under shop B's tenant (must never reduce shop A).
        ...[
          [idIn(fixtureB, "paid"), 500],
          [idIn(fixtureB, "openUnpaid"), 1500],
          [idIn(fixtureA, "paid"), 900],
        ].map(([orderId, amountMinor]) => ({
          id: nextId(),
          tenantId: tenantB,
          orderId: orderId as string,
          source: "payments_route",
          amountMinor: amountMinor as number,
          currency: "EGP",
          refundedAt: new Date(),
        })),
      ],
    });
  });

  afterAll(async () => {
    const where = { tenantId: { in: [tenantA, tenantB] } };
    await prisma.orderRefundRequestLine.deleteMany({ where });
    await prisma.orderRefundRequest.deleteMany({ where });
    await prisma.orderRefund.deleteMany({ where });
    await prisma.$disconnect();
  });

  it("nets recorded refunds per order; a legacy refunded event zeroes the order and is never subtracted twice", async () => {
    expect.hasAssertions();
    const summary = await sales.summarize({ tenantId: tenantA, ...RANGE });
    // 12 counted orders (the cancelled one is out). Six untouched orders 6 x 1000, `partial` 1000 - 250,
    // `fullRefundViaRecord` 1000 - 1000, legacy `refunded` 0, `refundedWithRecord` 0 (not negative),
    // created-only `createdOnlyPartial` 10000 - 2500 = 7500 and `createdOnlyFull` 10000 - 10000 = 0.
    expect(summary.ordersCount).toBe(12);
    expect(summary.totalSalesMinor).toBe(14_250);
  });

  it("another shop's refund rows (even naming this shop's order id) never move this shop's figure", async () => {
    expect.hasAssertions();
    const a = await sales.summarize({ tenantId: tenantA, ...RANGE });
    const b = await sales.summarize({ tenantId: tenantB, ...RANGE });
    expect(a.totalSalesMinor).toBe(14_250);
    // Shop B has no fixture refund rows of its own: 8 non-legacy counted 1000-orders, minus 500 on
    // `paid`, minus 1000 on `openUnpaid` (its 1500 refund floors at the order total), legacy ones are 0,
    // plus the two unrefunded 10000 created-only orders: 8000 - 500 - 1000 + 20000 = 26500. The row
    // naming shop A's `paid` order id under shop B moves nothing of A.
    expect(b.ordersCount).toBe(12);
    expect(b.totalSalesMinor).toBe(26_500);
  });

  it("an amount refunded without units leaves the top products alone", async () => {
    expect.hasAssertions();
    // 2026-10-10 holds only `fullRefundViaRecord` (placed on day index 9): fully covered by records.
    const day = await sales.summarize({
      tenantId: tenantA,
      from: "2026-10-10",
      to: "2026-10-11",
      timezone: "UTC",
      currency: "EGP",
    });
    expect(day.totalSalesMinor).toBe(0);
    expect(day.topProducts).toHaveLength(1);
    expect(day.topProducts[0]?.quantity).toBe(1);
    expect(day.topProducts[0]?.salesMinor).toBe(1000);
  });

  it("only units of this shop's paid refund requests leave the top products (wave 3b-2b)", async () => {
    expect.hasAssertions();
    const { order: sold } = fixtureA.find((one) => one.key === "fullRefundViaRecord") ?? {};
    await prisma.orderItem.updateMany({
      where: { tenantId: tenantA, orderId: sold?.id.toString() ?? "" },
      data: { quantity: 3 },
    });
    const request = async (
      key: ListFixtureKey,
      state: "open" | "done" | "void",
      tenantId = tenantA,
      quantity = 3,
    ) => {
      const { order } = fixtureA.find((entry) => entry.key === key) ?? {};
      if (order === undefined) throw new Error(`no fixture order ${key}`);
      const id = nextId();
      const at = new Date();
      await prisma.orderRefundRequest.create({
        data: {
          tenantId,
          id,
          orderId: order.id.toString(),
          refundKey: `key-${id}`,
          state,
          amountMinor: 1000,
          shippingMinor: 0,
          currency: "EGP",
          notifyCustomer: true,
          actorId: "staff-1",
          createdAt: at,
          settledAt: state === "open" ? null : at,
          lines: {
            create: order.items.map((item) => ({
              orderItemId: item.id.toString(),
              source: "unfulfilled",
              quantity,
              amountMinor: 1000,
            })),
          },
        },
      });
    };
    // 2026-10-10 holds only `fullRefundViaRecord`, now three units at 10.00
    const top = async () =>
      (
        await sales.summarize({
          tenantId: tenantA,
          from: "2026-10-10",
          to: "2026-10-11",
          timezone: "UTC",
          currency: "EGP",
        })
      ).topProducts.map((row) => [row.quantity, row.salesMinor]);

    await request("fullRefundViaRecord", "open");
    await request("fullRefundViaRecord", "void");
    await request("fullRefundViaRecord", "done", tenantB);
    expect(await top()).toEqual([[3, 3000]]);
    await request("fullRefundViaRecord", "done", tenantA, 1);
    expect(await top()).toEqual([[2, 2000]]);
    await request("fullRefundViaRecord", "done", tenantA, 2);
    expect(await top()).toEqual([]);
  });
});
