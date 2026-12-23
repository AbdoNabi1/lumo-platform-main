import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, PrismaUnitOfWork } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import { Money, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import { RefundPaymentLifecycle } from "../application/payment-lifecycle.use-cases";
import { PaymentIntent } from "../domain/payment-intent";
import { PaymentMethod, PspReference } from "../domain/value-objects/payment-references";
import { barrier, FakeRefundProvider } from "../test-support/refund-harness";
import { staticProviders } from "../test-support/static-provider-resolver";
import { Refund, type RefundSettlementFields, type RefundStatus } from "../domain/refund";
import { PaymentStatus } from "../domain/value-objects/payment-status";
import { PaymentEventTranslator } from "./payment-event-translator";
import { PrismaPaymentIntentRepository } from "./prisma-payment-intent-repository";

/**
 * Wave 3b-2a (T2a) - the refund settlement columns against a real PostgreSQL with the migrations applied
 * (CI `db-integration`; never production). Skipped without `DATABASE_URL_TEST`. Every row is scoped to
 * this run's own tenant.
 *
 *   DATABASE_URL_TEST=postgresql://lumo:***@localhost:5432/lumo_test pnpm --filter @platform/payments test
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const migrationPath = fileURLToPath(
  new URL(
    "../../../../packages/db/prisma/schema/migrations/20261215000000_refund_settlement/migration.sql",
    import.meta.url,
  ),
);

const OCCURRED_AT = new Date("2026-12-01T09:00:00.000Z");
const SENT_AT = new Date("2026-12-01T10:00:00.000Z");
const SETTLED_AT = new Date("2026-12-01T10:30:00.000Z");

function usd(amountMinor: number): Money {
  const result = Money.create(amountMinor, "USD");
  if (!result.ok) throw new Error("test setup: invalid money");
  return result.value;
}

describe.runIf(Boolean(databaseUrl))("refund settlement columns (integration)", () => {
  const tenantId = `tenant-itest-refund-settlement-${crypto.randomUUID()}`;
  const clock: Clock = { now: () => OCCURRED_AT };
  const ids: IdGenerator = { generate: () => crypto.randomUUID() };
  // Built lazily: a skipped suite still runs this callback, and there is no database URL then.
  let wired: ReturnType<typeof wire> | undefined;

  function wire() {
    const prisma = createTestPrismaClient(databaseUrl);
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(prisma),
      translator: new PaymentEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "payments",
    });
    const repository = new PrismaPaymentIntentRepository({
      prisma,
      outbox,
      context: rootEventContext(ids),
    });
    return { prisma, repository, unitOfWork: new PrismaUnitOfWork(prisma) };
  }
  const db = () => (wired ??= wire());

  afterAll(async () => {
    if (wired === undefined) return;
    await wired.prisma.refund.deleteMany({ where: { tenantId } });
    await wired.prisma.charge.deleteMany({ where: { tenantId } });
    await wired.prisma.paymentAttempt.deleteMany({ where: { tenantId } });
    await wired.prisma.paymentIntent.deleteMany({ where: { tenantId } });
    await wired.prisma.$disconnect();
  });

  /** A captured intent holding exactly this refund; `version` 0 inserts, otherwise it updates. */
  function intentWith(intentId: string, refund: Refund, version: number): PaymentIntent {
    return PaymentIntent.reconstitute(
      UniqueEntityId.from(intentId),
      `order-${intentId}`,
      usd(5000),
      PaymentStatus.from("captured"),
      [],
      [refund],
      version,
      { provider: "stripe" },
    );
  }

  function refund(id: string, status: RefundStatus, fields?: RefundSettlementFields): Refund {
    return Refund.create(UniqueEntityId.from(id), usd(400), OCCURRED_AT, status, id, fields);
  }

  async function save(intent: PaymentIntent): Promise<void> {
    await db().unitOfWork.run(async (tx) => db().repository.save(intent, tenantId, tx));
  }

  /** Stores a never-sent pending refund, then saves it again as `next`; returns what reads back. */
  async function saveTwice(status: RefundStatus, fields: RefundSettlementFields) {
    const intentId = ids.generate();
    const refundId = ids.generate();
    await save(intentWith(intentId, refund(refundId, "pending"), 0));
    const stored = await db().repository.findById(intentId, tenantId);
    if (stored === null) throw new Error("test setup: intent not stored");
    await save(intentWith(intentId, refund(refundId, status, fields), stored.version));
    const loaded = await db().repository.findById(intentId, tenantId);
    return loaded!.refunds[0]!;
  }

  async function seedIntent(): Promise<string> {
    const id = ids.generate();
    await db().prisma.paymentIntent.create({
      data: {
        id,
        tenantId,
        orderRef: `order-${id}`,
        amountMinor: 5000,
        currency: "USD",
        status: "captured",
        provider: "stripe",
        paymentMethod: {},
      },
    });
    return id;
  }

  const row = (id: string) => db().prisma.refund.findUniqueOrThrow({ where: { id } });

  it("G1 a new reservation is stored never-sent, and a later save writes sent_at", async () => {
    const intentId = ids.generate();
    const refundId = ids.generate();
    await save(intentWith(intentId, refund(refundId, "pending"), 0));
    expect((await row(refundId)).sentAt).toBeNull();

    const stored = await db().repository.findById(intentId, tenantId);
    await save(
      intentWith(intentId, refund(refundId, "pending", { sentAt: SENT_AT }), stored!.version),
    );
    const loaded = await db().repository.findById(intentId, tenantId);
    expect(loaded!.refunds[0]!.sentAt).toEqual(SENT_AT);
  });

  it("G2 who settled a refund, when and why survive a save and a reload", async () => {
    const loaded = await saveTwice("completed", {
      sentAt: SENT_AT,
      settledAt: SETTLED_AT,
      settledBy: "staff-1",
      settlementNote: "seen in the provider dashboard",
    });
    expect(loaded.status).toBe("completed");
    expect(loaded.settledAt).toEqual(SETTLED_AT);
    expect(loaded.settledBy).toBe("staff-1");
    expect(loaded.settlementNote).toBe("seen in the provider dashboard");
  });

  it("G3 why a refund failed survives a save and a reload", async () => {
    const loaded = await saveTwice("failed", { failureReason: "provider refused" });
    expect(loaded.status).toBe("failed");
    expect(loaded.failureReason).toBe("provider refused");
  });

  /** A stored, captured, provider-authorised intent with no refund yet. */
  async function seedCapturedIntent(): Promise<string> {
    const intentId = ids.generate();
    const intent = PaymentIntent.createIntent(
      UniqueEntityId.from(intentId),
      `order-${intentId}`,
      usd(5000),
      "stripe",
    );
    const reference = PspReference.create(`pi_${intentId}`);
    const method = PaymentMethod.create("tok_itest", "visa");
    if (!reference.ok || !method.ok) throw new Error("test setup: invalid reference");
    intent.markProcessing(ids.generate(), OCCURRED_AT);
    intent.authorize(reference.value, method.value, 5000, ids.generate(), OCCURRED_AT);
    intent.requestCapture(ids.generate(), OCCURRED_AT);
    intent.markCaptured(ids.generate(), OCCURRED_AT);
    await save(intent);
    return intentId;
  }

  it("G4 two transactions claim one reservation: one commits sent_at, the other loses the version race", async () => {
    const intentId = ids.generate();
    const refundId = ids.generate();
    await save(intentWith(intentId, refund(refundId, "pending"), 0));
    const version = async () =>
      (await db().prisma.paymentIntent.findUniqueOrThrow({ where: { id: intentId } })).version;
    const before = await version();
    const bothRead = barrier(2);
    const claim = () =>
      db().unitOfWork.run(async (tx) => {
        const intent = await db().repository.findById(intentId, tenantId, tx);
        await bothRead();
        const claimed = intent!.markSent(refundId, SENT_AT);
        await db().repository.save(intent!, tenantId, tx);
        return claimed;
      });

    const results = await Promise.allSettled([claim(), claim()]);

    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(ConcurrencyError);
    expect(await version()).toBe(before + 1);
    expect((await row(refundId)).sentAt).toEqual(SENT_AT);
  }, 30_000);

  it("G5 two concurrent refunds of one key over the real repository call the provider once", async () => {
    const intentId = await seedCapturedIntent();
    const provider = new FakeRefundProvider();
    provider.onRefund = () => new Promise<void>((resolve) => setTimeout(resolve, 200));
    const lifecycle = new RefundPaymentLifecycle({
      intents: db().repository,
      unitOfWork: db().unitOfWork,
      idGenerator: ids,
      clock: { now: () => new Date() },
      providers: staticProviders(provider),
    });
    const refundOnce = () =>
      lifecycle.execute({
        tenantId,
        paymentIntentId: intentId,
        amountMinor: 400,
        currency: "USD",
        idempotencyKey: `itest-${intentId}`,
      });

    const results = await Promise.all([refundOnce(), refundOnce()]);

    expect(provider.calls).toHaveLength(1);
    expect(results.every((r) => r.ok)).toBe(true);
    const rows = await db().prisma.refund.findMany({ where: { intentId } });
    expect(rows.map((r) => r.status)).toEqual(["completed"]);
  }, 30_000);

  it("G8 the settlement columns save and reload under row-level security", async () => {
    const intentId = ids.generate();
    const refundId = ids.generate();
    await save(intentWith(intentId, refund(refundId, "pending"), 0));

    const loaded = await runWithRlsEnforced(
      db().prisma,
      tenantId,
      [
        { schema: "payments", table: "payment_intents" },
        { schema: "payments", table: "charges" },
        { schema: "payments", table: "refunds" },
        { schema: "payments", table: "payment_attempts" },
        { schema: "platform", table: "outbox" },
      ],
      async (tx) => {
        const stored = await db().repository.findById(intentId, tenantId, tx);
        await db().repository.save(
          intentWith(
            intentId,
            refund(refundId, "failed", { sentAt: SENT_AT, failureReason: "staff: not paid" }),
            stored!.version,
          ),
          tenantId,
          tx,
        );
        return db().repository.findById(intentId, tenantId, tx);
      },
    );

    expect(loaded!.refunds[0]!.sentAt).toEqual(SENT_AT);
    expect(loaded!.refunds[0]!.failureReason).toBe("staff: not paid");
  });

  it("G6 the migration's backfill marks only never-marked pending rows as sent", async () => {
    const statement = readFileSync(migrationPath, "utf8")
      .replace(/\r\n/g, "\n")
      .match(/UPDATE "payments"\."refunds"[\s\S]*?"sent_at" IS NULL;/)?.[0];
    if (statement === undefined) throw new Error("migration backfill statement not found");

    const intentId = await seedIntent();
    const seed = async (status: string, sentAt: Date | null) => {
      const id = ids.generate();
      await db().prisma.refund.create({
        data: {
          id,
          tenantId,
          intentId,
          amountMinor: 100,
          status,
          occurredAt: OCCURRED_AT,
          sentAt,
        },
      });
      return id;
    };
    const pending = await seed("pending", null);
    const completed = await seed("completed", null);
    const failed = await seed("failed", null);
    const alreadySent = await seed("pending", SENT_AT);

    // Narrowed to this suite's tenant so it never touches other data.
    await db().prisma.$executeRawUnsafe(statement.replace(/;$/, ` AND "tenant_id" = $1`), tenantId);

    expect((await row(pending)).sentAt).toEqual(OCCURRED_AT);
    expect((await row(completed)).sentAt).toBeNull();
    expect((await row(failed)).sentAt).toBeNull();
    expect((await row(alreadySent)).sentAt).toEqual(SENT_AT);
  });

  it("G7 the database refuses a refund status outside pending, completed and failed", async () => {
    const intentId = await seedIntent();
    await expect(
      db().prisma.refund.create({
        data: {
          id: ids.generate(),
          tenantId,
          intentId,
          amountMinor: 100,
          status: "unconfirmed",
          occurredAt: OCCURRED_AT,
        },
      }),
    ).rejects.toThrow(/refunds_status_check/);
  });

  it("G9 a row inserted the old way, without the new columns, reads as sent", async () => {
    const intentId = await seedIntent();
    const refundId = ids.generate();
    await db().prisma.$executeRaw`
      INSERT INTO "payments"."refunds"
        ("id", "tenant_id", "intent_id", "amount_minor", "status", "occurred_at", "idempotency_key")
      VALUES
        (${refundId}::uuid, ${tenantId}, ${intentId}::uuid, 100, 'pending', ${OCCURRED_AT}, ${refundId})`;

    const loaded = await db().repository.findById(intentId, tenantId);
    expect(loaded!.refunds[0]!.sentAt).toBeInstanceOf(Date);
    expect(loaded!.refunds[0]!.settledAt).toBeUndefined();
    expect(loaded!.refunds[0]!.failureReason).toBeUndefined();
  });
});
