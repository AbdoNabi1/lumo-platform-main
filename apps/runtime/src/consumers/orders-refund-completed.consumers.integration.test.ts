import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PrismaOutboxStore, PrismaProcessedEventStore, PrismaUnitOfWork } from "@platform/db";
import type { Database, TransactionClient } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import {
  EventConsumer,
  InMemoryDeadLetterStore,
  OutboxWriter,
  RetryPolicy,
  rootEventContext,
  type ProcessedEventStore,
} from "@platform/messaging";
import {
  OrderEventTranslator,
  OrdersRefundCompletedConsumer,
  PrismaOrderRefundRepository,
  PrismaOrderRepository,
  RecordOrderRefund,
  type OrderRefundInsert,
  type OrderRefundRepository,
  type RefundCompletedPayload,
} from "@platform/orders";
import type { Logger } from "@platform/utils";

/**
 * Wave 3b-1a R10: the REAL refund consumer, recorder, Prisma order/refund repositories,
 * `PrismaUnitOfWork` and `PrismaProcessedEventStore` driven through `EventConsumer` against a
 * throwaway PostgreSQL with the migrations applied (CI `db-integration`; never production):
 *
 *   DATABASE_URL_TEST=postgresql://user:***@localhost:5432/lumo_test pnpm --filter @platform/runtime test
 *
 * Skipped without `DATABASE_URL_TEST`. Failure injection wraps the REAL stores (a thin delegate
 * that throws at the chosen step); no in-memory effect counter stands in for a rolled-back write.
 * Every row this suite touches is scoped to its own tenant, its fixture order/refund ids and its
 * own inbox consumer group / message ids.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const GROUP = "orders.refund-completed.itest";
const CURRENCY = "EGP";
const tables = [{ schema: "orders", table: "order_refunds" }] as const;
const migrationPath = fileURLToPath(
  new URL(
    "../../../../packages/db/prisma/schema/migrations/20261212000000_order_refunds/migration.sql",
    import.meta.url,
  ),
);

const fid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
// Fixture id blocks: orders 1-9, payment intents 11-19, refunds 21-39, messages 41-59.
const order = (n: number): string => fid(n);
const intent = (n: number): string => fid(10 + n);
const refundId = (n: number): string => fid(20 + n);
const messageId = (n: number): string => fid(40 + n);

/** Delegates to the real refund repository; throws on demand and reports what really inserted. */
class InjectedRefundRepository implements OrderRefundRepository {
  failInsert = false;
  readonly inserted: { readonly paymentRefundId: string | null; readonly inserted: boolean }[] = [];
  constructor(private readonly real: OrderRefundRepository) {}
  async insertIfAbsent(record: OrderRefundInsert, tenantId: string, tx?: unknown) {
    if (this.failInsert) throw new Error("injected refund insert failure");
    const inserted = await this.real.insertIfAbsent(record, tenantId, tx);
    this.inserted.push({ paymentRefundId: record.paymentRefundId, inserted });
    return inserted;
  }
  listByOrder(tenantId: string, orderId: string, tx?: unknown) {
    return this.real.listByOrder(tenantId, orderId, tx);
  }
  sumCompletedByOrders(tenantId: string, orderIds: readonly string[], tx?: unknown) {
    return this.real.sumCompletedByOrders(tenantId, orderIds, tx);
  }
}

/** Delegates to the real `PrismaProcessedEventStore`; can fail the marker write or hide an existing marker. */
class InjectedInbox implements ProcessedEventStore {
  failRecord = false;
  hideExisting = false;
  constructor(private readonly real: ProcessedEventStore) {}
  has(id: string): Promise<boolean> {
    return this.hideExisting ? Promise.resolve(false) : this.real.has(id);
  }
  recordIfNew(id: string, processedAt: string, tx?: unknown): Promise<boolean> {
    if (this.failRecord) return Promise.reject(new Error("injected inbox failure"));
    return this.real.recordIfNew(id, processedAt, tx);
  }
}

describe.runIf(Boolean(databaseUrl))("orders refund-completed consumer (Postgres)", () => {
  let prisma: Database;
  const tenant = `refund-consumer-itest-${crypto.randomUUID()}`;
  const otherTenant = `refund-consumer-itest-${crypto.randomUUID()}`;
  const serializer = new InMemoryEventSerializer();
  const clock = { now: () => new Date("2026-01-01T00:00:01.000Z") };
  const messages: { level: string; message: string }[] = [];
  const logger: Logger = {
    debug: () => undefined,
    info: (message) => void messages.push({ level: "info", message }),
    warn: (message) => void messages.push({ level: "warn", message }),
    error: (message) => void messages.push({ level: "error", message }),
    child: () => logger,
  };

  function wire() {
    const unitOfWork = new PrismaUnitOfWork(prisma);
    const orders = new PrismaOrderRepository({
      prisma,
      outbox: new OutboxWriter({
        store: new PrismaOutboxStore(prisma),
        translator: new OrderEventTranslator(),
        serializer,
        clock,
        producer: "orders",
      }),
      context: rootEventContext({ generate: () => crypto.randomUUID() }),
    });
    const refunds = new InjectedRefundRepository(new PrismaOrderRefundRepository({ prisma }));
    const inbox = new InjectedInbox(new PrismaProcessedEventStore(prisma, GROUP));
    const recorder = new RecordOrderRefund({
      orders,
      refunds,
      unitOfWork,
      idGenerator: { generate: () => crypto.randomUUID() },
    });
    const deadLetters = new InMemoryDeadLetterStore();
    const consumer = new EventConsumer<RefundCompletedPayload, TransactionClient>(
      new OrdersRefundCompletedConsumer({ recordOrderRefund: recorder, logger }),
      {
        serializer,
        processedEvents: inbox,
        deadLetters,
        retryPolicy: new RetryPolicy({
          maxAttempts: 1,
          baseDelayMs: 1,
          factor: 2,
          maxDelayMs: 1,
          jitter: () => 0,
        }),
        clock,
        logger,
        sleep: () => Promise.resolve(),
        unitOfWork,
      },
    );
    return { consumer, recorder, refunds, inbox, deadLetters };
  }

  function message(
    id: string,
    orderId: string,
    refund: string,
    options: { amountMinor?: number; refundKey?: string } = {},
  ) {
    const serialized = serializer.serialize({
      messageId: id,
      type: "payments.refund.completed",
      eventVersion: 1,
      aggregateId: intent(1),
      aggregateType: "payment_intent",
      occurredAt: "2026-01-01T00:00:00.000Z",
      correlationId: "c",
      causationId: "c",
      tenantId: tenant,
      metadata: {},
      payload: {
        orderRef: orderId,
        amountMinor: options.amountMinor ?? 100,
        currency: CURRENCY,
        state: "completed",
        refundId: refund,
        paymentIntentId: intent(1),
        ...(options.refundKey === undefined ? {} : { refundKey: options.refundKey }),
      },
    });
    return {
      topic: "payments.refund.completed.v1",
      key: intent(1),
      value: serialized.data,
      headers: {
        type: serialized.type,
        eventVersion: String(serialized.eventVersion),
        contentType: serialized.contentType,
      },
    };
  }

  const rows = (orderId: string) =>
    prisma.orderRefund.findMany({ where: { tenantId: tenant, orderId }, orderBy: { id: "asc" } });
  const markers = (ids: readonly string[]) =>
    prisma.processedEvent.findMany({
      where: { consumerGroup: GROUP, messageId: { in: [...ids] } },
      orderBy: { messageId: "asc" },
    });

  /** The migration's backfill INSERT, narrowed to this suite's tenant so it never touches other data. */
  function backfillStatement(): string {
    const statement = readFileSync(migrationPath, "utf8").match(
      /INSERT INTO "orders"\."order_refunds"[\s\S]*?ON CONFLICT \("tenant_id", "payment_refund_id"\) DO NOTHING;/,
    )?.[0];
    const filter = /WHERE r\."status" = 'completed' AND r\."amount_minor" > 0/;
    if (statement === undefined || !filter.test(statement))
      throw new Error("migration backfill statement not found");
    return statement.replace(filter, (match) => `${match} AND r."tenant_id" = '${tenant}'`);
  }
  const runBackfill = () => prisma.$transaction((tx) => tx.$executeRawUnsafe(backfillStatement()));

  async function seedPayment(n: number, orderId: string, idempotencyKey: string | null) {
    await prisma.paymentIntent.create({
      data: {
        id: intent(n),
        tenantId: tenant,
        orderRef: orderId,
        amountMinor: 1000,
        currency: CURRENCY,
        status: "captured",
        provider: "cod",
        updatedAt: new Date(),
      },
    });
    await prisma.refund.create({
      data: {
        id: refundId(n),
        tenantId: tenant,
        intentId: intent(n),
        amountMinor: 100,
        status: "completed",
        occurredAt: new Date("2026-01-01T00:00:00.000Z"),
        idempotencyKey,
      },
    });
  }

  async function cleanup() {
    await prisma.orderRefund.deleteMany({ where: { tenantId: { in: [tenant, otherTenant] } } });
    await prisma.processedEvent.deleteMany({ where: { consumerGroup: GROUP } });
    await prisma.refund.deleteMany({ where: { tenantId: tenant } });
    await prisma.paymentIntent.deleteMany({ where: { tenantId: tenant } });
  }

  /** Removes this suite's fixture orders: its tenant's rows plus any leftover under its fixed order ids. */
  async function purgeOrders() {
    const ids = Array.from({ length: 9 }, (_, index) => order(index + 1));
    await prisma.orderShippingAddress.deleteMany({
      where: { OR: [{ tenantId: tenant }, { orderId: { in: ids } }] },
    });
    await prisma.orderEvent.deleteMany({
      where: { OR: [{ tenantId: tenant }, { orderId: { in: ids } }] },
    });
    await prisma.orderItem.deleteMany({
      where: { OR: [{ tenantId: tenant }, { orderId: { in: ids } }] },
    });
    await prisma.order.deleteMany({ where: { OR: [{ tenantId: tenant }, { id: { in: ids } }] } });
  }

  beforeAll(async () => {
    prisma = createTestPrismaClient(databaseUrl);
    await cleanup();
    await purgeOrders();
    for (let n = 1; n <= 9; n += 1) {
      const orderId = order(n);
      await prisma.$transaction([
        prisma.order.create({
          data: {
            id: orderId,
            tenantId: tenant,
            orderNumber: `refund-consumer-${n}`,
            customerRef: "test",
            currency: CURRENCY,
          },
        }),
        prisma.orderItem.create({
          data: {
            id: fid(60 + n),
            tenantId: tenant,
            orderId,
            productRef: "product",
            name: "Item",
            unitPriceAmountMinor: 1000,
            quantity: 1,
          },
        }),
        prisma.orderEvent.create({
          data: {
            id: fid(70 + n),
            tenantId: tenant,
            orderId,
            type: "placed",
            occurredAt: new Date("2025-12-31T00:00:00.000Z"),
          },
        }),
        prisma.orderShippingAddress.create({
          data: {
            orderId,
            tenantId: tenant,
            line1: "1 Main",
            city: "Cairo",
            postalCode: "11511",
            country: "EG",
          },
        }),
      ]);
    }
  });
  beforeEach(async () => {
    messages.length = 0;
    await cleanup();
  });
  afterAll(async () => {
    await cleanup();
    await purgeOrders();
    await prisma.$disconnect();
  });

  it("collapses concurrent delivery of one message id to one refund row and one marker", async () => {
    expect.hasAssertions();
    const { consumer, deadLetters } = wire();
    const delivery = message(messageId(1), order(1), refundId(1));
    await Promise.all([consumer.consume(delivery), consumer.consume(delivery)]);
    const stored = await rows(order(1));
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ paymentRefundId: refundId(1), amountMinor: 100 });
    expect(await markers([messageId(1)])).toHaveLength(1);
    expect(deadLetters.snapshot()).toHaveLength(0);
  });

  it("records one refund row and both distinct markers for different message ids of one refund id", async () => {
    expect.hasAssertions();
    const { consumer, deadLetters } = wire();
    await Promise.all([
      consumer.consume(message(messageId(2), order(2), refundId(2))),
      consumer.consume(message(messageId(3), order(2), refundId(2))),
    ]);
    expect(await rows(order(2))).toHaveLength(1);
    expect((await markers([messageId(2), messageId(3)])).map((m) => m.messageId)).toEqual([
      messageId(2),
      messageId(3),
    ]);
    expect(deadLetters.snapshot()).toHaveLength(0);
  });

  it("keeps two same-amount refunds with different refund ids as two rows", async () => {
    expect.hasAssertions();
    const { consumer, refunds } = wire();
    await consumer.consume(message(messageId(4), order(3), refundId(3), { amountMinor: 250 }));
    await consumer.consume(message(messageId(5), order(3), refundId(4), { amountMinor: 250 }));
    expect((await rows(order(3))).map((row) => row.paymentRefundId).sort()).toEqual([
      refundId(3),
      refundId(4),
    ]);
    expect(await refunds.sumCompletedByOrders(tenant, [order(3)])).toEqual(
      new Map([[order(3), 500]]),
    );
    expect(await markers([messageId(4), messageId(5)])).toHaveLength(2);
  });

  it("rolls the insert back when the inbox write fails, then a retry commits one row and marker", async () => {
    expect.hasAssertions();
    const { consumer, refunds, inbox, deadLetters } = wire();
    const delivery = message(messageId(6), order(4), refundId(5));
    inbox.failRecord = true;
    await consumer.consume(delivery);
    // The insert really ran inside the transaction before the inbox step threw ...
    expect(refunds.inserted).toEqual([{ paymentRefundId: refundId(5), inserted: true }]);
    // ... and nothing of it survived.
    expect(await rows(order(4))).toHaveLength(0);
    expect(await markers([messageId(6)])).toHaveLength(0);
    expect(deadLetters.snapshot().map((entry) => entry.error)).toEqual(["injected inbox failure"]);
    inbox.failRecord = false;
    await consumer.consume(delivery);
    expect(await rows(order(4))).toHaveLength(1);
    expect(await markers([messageId(6)])).toHaveLength(1);
  });

  it("writes no marker when the refund insert fails, then a retry succeeds", async () => {
    expect.hasAssertions();
    const { consumer, refunds, deadLetters } = wire();
    const delivery = message(messageId(7), order(5), refundId(6));
    refunds.failInsert = true;
    await consumer.consume(delivery);
    expect(await rows(order(5))).toHaveLength(0);
    expect(await markers([messageId(7)])).toHaveLength(0);
    expect(deadLetters.snapshot().map((entry) => entry.error)).toEqual([
      "injected refund insert failure",
    ]);
    refunds.failInsert = false;
    await consumer.consume(delivery);
    expect(await rows(order(5))).toHaveLength(1);
    expect(await markers([messageId(7)])).toHaveLength(1);
  });

  it("rolls a lost inbox race back without dead-lettering the benign duplicate", async () => {
    expect.hasAssertions();
    const { consumer, refunds, inbox, deadLetters } = wire();
    await consumer.consume(message(messageId(8), order(6), refundId(7)));
    expect(await rows(order(6))).toHaveLength(1);
    // A redelivery of the SAME message id that passed the pre-check before the winner committed,
    // carrying a refund the winner never saw: its insert succeeds, then its marker loses the race.
    inbox.hideExisting = true;
    await consumer.consume(message(messageId(8), order(6), refundId(8)));
    expect(refunds.inserted.at(-1)).toEqual({ paymentRefundId: refundId(8), inserted: true });
    expect((await rows(order(6))).map((row) => row.paymentRefundId)).toEqual([refundId(7)]);
    expect(await markers([messageId(8)])).toHaveLength(1);
    expect(deadLetters.snapshot()).toHaveLength(0);
    expect(messages).toContainEqual({
      level: "warn",
      message: "integration event was concurrently processed twice",
    });
    expect(messages.filter((entry) => entry.level === "error")).toEqual([]);
  });

  it("is invisible to another tenant and visible to its own under real RLS", async () => {
    expect.hasAssertions();
    const { consumer, refunds } = wire();
    await consumer.consume(message(messageId(9), order(7), refundId(9)));
    expect(
      await runWithRlsEnforced(prisma, otherTenant, tables, (tx) =>
        refunds.listByOrder(tenant, order(7), tx),
      ),
    ).toEqual([]);
    expect(
      await runWithRlsEnforced(prisma, tenant, tables, (tx) =>
        refunds.listByOrder(tenant, order(7), tx),
      ),
    ).toHaveLength(1);
  });

  describe("migration INSERT / live recorder / consumer overlap on one refund key", () => {
    const live = (recorder: RecordOrderRefund, n: number, orderId: string) =>
      recorder.execute({
        tenantId: tenant,
        orderId,
        paymentIntentId: intent(n),
        paymentRefundId: refundId(n),
        amountMinor: 100,
        currency: CURRENCY,
        refundedAt: new Date("2026-01-01T00:00:00.000Z"),
        source: "payments_route",
      });

    it("backfill first: the migration row wins and the live recorder and consumer only deduplicate", async () => {
      expect.hasAssertions();
      const { consumer, recorder } = wire();
      await seedPayment(2, order(8), null);
      expect(await runBackfill()).toBe(1);
      const recorded = await live(recorder, 2, order(8));
      expect(recorded).toMatchObject({ ok: true, value: { recorded: false, reason: "duplicate" } });
      await consumer.consume(message(messageId(10), order(8), refundId(2)));
      const stored = await rows(order(8));
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ source: "backfill", amountMinor: 100 });
      expect(await markers([messageId(10)])).toHaveLength(1);
      expect(await runBackfill()).toBe(0);
      expect(await rows(order(8))).toHaveLength(1);
    });

    it("live first: the recorder row wins and the consumer and migration only deduplicate", async () => {
      expect.hasAssertions();
      const { consumer, recorder } = wire();
      const key = `${order(9)}:order-refund`;
      await seedPayment(3, order(9), key);
      const recorded = await live(recorder, 3, order(9));
      expect(recorded).toMatchObject({ ok: true, value: { recorded: true } });
      await consumer.consume(message(messageId(11), order(9), refundId(3), { refundKey: key }));
      expect(await runBackfill()).toBe(0);
      const stored = await rows(order(9));
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({ source: "payments_route", amountMinor: 100 });
      expect(await markers([messageId(11)])).toHaveLength(1);
    });

    it("concurrent migration, recorder and consumer leave exactly one money row", async () => {
      expect.hasAssertions();
      const { consumer, recorder, deadLetters } = wire();
      await seedPayment(4, order(8), `${order(8)}:order-refund`);
      const [migrated, recorded] = await Promise.all([
        runBackfill(),
        live(recorder, 4, order(8)),
        consumer.consume(
          message(messageId(12), order(8), refundId(4), { refundKey: `${order(8)}:order-refund` }),
        ),
      ]);
      expect(recorded.ok).toBe(true);
      expect(migrated).toBeLessThanOrEqual(1);
      expect(await rows(order(8))).toHaveLength(1);
      expect(await markers([messageId(12)])).toHaveLength(1);
      expect(deadLetters.snapshot()).toHaveLength(0);
    });
  });
});
