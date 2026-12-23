import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator, PaymentProvider, ProviderIntent } from "@platform/contracts";
import { Money, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import type { TransactionalUnitOfWork } from "@platform/repository";
import type { TransactionClient } from "@platform/db";
import { RefundPaymentLifecycle } from "./application/payment-lifecycle.use-cases";
import { PaymentIntent } from "./domain/payment-intent";
import { Refund, type RefundSettlementFields } from "./domain/refund";
import { PaymentStatus } from "./domain/value-objects/payment-status";
import { PaymentMethod, PspReference } from "./domain/value-objects/payment-references";
import { PaymentEventTranslator } from "./infrastructure/payment-event-translator";
import { PaymentIntentMapper } from "./infrastructure/payment-intent.mapper";
import { PrismaPaymentIntentRepository } from "./infrastructure/prisma-payment-intent-repository";
import { PostgresLikePaymentIntentRepository } from "./test-support/postgres-like-payment-intent-repository";
import { staticProviders } from "./test-support/static-provider-resolver";

/** Wave 3b-2a (T2a): a refund CARRIES when it was sent and how it was settled, and that survives storage. */

const FIELDS = ["sentAt", "settledAt", "settledBy", "settlementNote", "failureReason"] as const;

const settlement: Required<RefundSettlementFields> = {
  sentAt: new Date("2026-12-01T10:00:00.000Z"),
  settledAt: new Date("2026-12-01T10:30:00.000Z"),
  settledBy: "staff-1",
  settlementNote: "checked in the dashboard",
  failureReason: "provider refused",
};

function usd(amountMinor: number): Money {
  const result = Money.create(amountMinor, "USD");
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

function capturedIntent(): PaymentIntent {
  const intent = PaymentIntent.createIntent(
    UniqueEntityId.from("intent-1"),
    "order-1",
    usd(1000),
    "stripe",
  );
  intent.markProcessing("seed-1", new Date(0));
  const reference = PspReference.create("pi_1");
  const method = PaymentMethod.create("tok_seed", "visa");
  if (!reference.ok || !method.ok) throw new Error("invalid fixture");
  intent.authorize(reference.value, method.value, 1000, "seed-2", new Date(0));
  intent.requestCapture("seed-3", new Date(0));
  intent.markCaptured("seed-4", new Date(0));
  intent.pullDomainEvents();
  return intent;
}

/** The captured intent, stored at `version`, holding one pending refund with these fields. */
function intentWithRefund(fields?: RefundSettlementFields, version = 1): PaymentIntent {
  const base = capturedIntent();
  return PaymentIntent.reconstitute(
    base.id,
    base.orderRef,
    base.amount,
    PaymentStatus.from("captured"),
    base.charges,
    [Refund.create(UniqueEntityId.from("refund-1"), usd(400), new Date(0), "pending", "k", fields)],
    version,
    { provider: "stripe" },
  );
}

describe("Refund carries the settlement fields", () => {
  it("exposes what it was created with", () => {
    const refund = intentWithRefund(settlement).refunds[0]!;
    for (const field of FIELDS) expect(refund[field]).toEqual(settlement[field]);
  });

  it("requestRefund records the given sent time, and a replay of the key keeps the first one", () => {
    const intent = capturedIntent();
    const first = intent.requestRefund(usd(400), "r-1", new Date(0), "k", settlement.sentAt);
    expect(first.refund.sentAt).toEqual(settlement.sentAt);
    const replay = intent.requestRefund(usd(400), "r-2", new Date(0), "k", new Date(5));
    expect(replay.refund.sentAt).toEqual(settlement.sentAt);
  });

  it("requestRefund without a sent time leaves the refund never sent", () => {
    const { refund } = capturedIntent().requestRefund(usd(400), "r-1", new Date(0), "k");
    expect(refund.sentAt).toBeUndefined();
  });
});

describe("PaymentIntentMapper - settlement fields", () => {
  it("writes an explicit null for each unset field, so no column default can fill it", () => {
    const [row] = PaymentIntentMapper.toRefundRows(intentWithRefund(), "tenant-1");
    for (const field of FIELDS) expect(row).toHaveProperty(field, null);
  });

  it("round-trips every field", () => {
    const intent = intentWithRefund(settlement);
    const rows = PaymentIntentMapper.toRefundRows(intent, "tenant-1");
    expect(rows[0]).toMatchObject(settlement);

    const loaded = PaymentIntentMapper.toDomain(
      { ...PaymentIntentMapper.toIntentRow(intent, "tenant-1"), paymentMethod: {} },
      [],
      rows,
    );
    for (const field of FIELDS) expect(loaded.refunds[0]![field]).toEqual(settlement[field]);
  });

  it("reads a null or missing column as unset", () => {
    const intent = intentWithRefund();
    const intentRow = {
      ...PaymentIntentMapper.toIntentRow(intent, "tenant-1"),
      paymentMethod: {},
    };
    const stored = PaymentIntentMapper.toRefundRows(intent, "tenant-1");
    const bare = {
      id: "refund-1",
      amountMinor: 400,
      status: "pending",
      occurredAt: new Date(0),
    };
    for (const rows of [stored, [bare]]) {
      const refund = PaymentIntentMapper.toDomain(intentRow, [], rows).refunds[0]!;
      for (const field of FIELDS) expect(refund[field]).toBeUndefined();
    }
  });
});

describe("PrismaPaymentIntentRepository - settlement fields write path", () => {
  async function save(intent: PaymentIntent, rowExists: boolean) {
    const updates: unknown[] = [];
    const creates: unknown[] = [];
    const client = {
      paymentIntent: { updateMany: async () => ({ count: 1 }) },
      charge: { createMany: async () => undefined },
      paymentAttempt: { createMany: async () => undefined },
      refund: {
        updateMany: async ({ data }: { data: unknown }) => {
          updates.push(data);
          return { count: rowExists ? 1 : 0 };
        },
        create: async ({ data }: { data: unknown }) => void creates.push(data),
      },
    };
    const clock: Clock = { now: () => new Date(0) };
    const repository = new PrismaPaymentIntentRepository({
      prisma: {} as never,
      outbox: new OutboxWriter({
        store: new InMemoryOutboxStore(),
        translator: new PaymentEventTranslator(),
        serializer: new InMemoryEventSerializer(),
        clock,
        producer: "payments",
      }) as never,
      context: rootEventContext({ generate: () => "ctx-1" }),
    });
    await repository.save(intent, "tenant-1", client as unknown as TransactionClient);
    return { updates, creates };
  }

  it("updates an existing refund row with its status and every settlement field", async () => {
    const { updates, creates } = await save(intentWithRefund(settlement), true);
    expect(updates).toEqual([{ status: "pending", ...settlement }]);
    expect(creates).toEqual([]);
  });

  it("creates a new never-sent row with an explicit null sent time", async () => {
    const { creates } = await save(intentWithRefund(), false);
    expect(creates).toHaveLength(1);
    expect(creates[0]).toHaveProperty("sentAt", null);
  });
});

describe("RefundPaymentLifecycle - the reservation is stored as sent (until T2b)", () => {
  // T2b replaces this: the reservation will be written never-sent (sentAt null) and a separate claim
  // will set sentAt right before the provider call. Until then this lifecycle sends right after
  // reserving, so a new pending row must NOT read as "never sent".
  it("commits sent_at = now before the provider is called", async () => {
    const now = new Date("2026-12-23T08:00:00.000Z");
    const repo = new PostgresLikePaymentIntentRepository();
    repo.seed(capturedIntent());
    const seenDuringCall: { status: string; sentAt: Date | undefined }[] = [];
    const provider: PaymentProvider = {
      createIntent: (): Promise<ProviderIntent> => Promise.reject(new Error("unused")),
      capture: () => Promise.resolve(),
      cancel: () => Promise.resolve(),
      verifyWebhook: () => Promise.resolve(true),
      refund: async () => {
        const stored = await repo.findById("intent-1", "tenant-local");
        const refund = stored!.refunds[0]!;
        seenDuringCall.push({ status: refund.status, sentAt: refund.sentAt });
      },
    };
    let next = 0;
    const ids: IdGenerator = { generate: () => `evt-${(next += 1)}` };
    const unitOfWork: TransactionalUnitOfWork<unknown> = { run: (work) => work(undefined) };

    const result = await new RefundPaymentLifecycle({
      intents: repo,
      unitOfWork,
      idGenerator: ids,
      clock: { now: () => now },
      providers: staticProviders(provider),
    }).execute({
      paymentIntentId: "intent-1",
      tenantId: "tenant-local",
      amountMinor: 400,
      currency: "USD",
    });

    expect(result.ok).toBe(true);
    expect(seenDuringCall).toEqual([{ status: "pending", sentAt: now }]);
    const after = await repo.findById("intent-1", "tenant-local");
    expect(after!.refunds[0]!.status).toBe("completed");
    expect(after!.refunds[0]!.sentAt).toEqual(now);
  });
});
