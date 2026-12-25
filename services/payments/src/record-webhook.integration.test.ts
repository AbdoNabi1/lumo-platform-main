import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PaymentProvider } from "@platform/contracts";
import { PrismaOutboxStore, PrismaUnitOfWork } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import { Money, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { CapturePaymentLifecycle } from "./application/payment-lifecycle.use-cases";
import { RecordWebhook } from "./application/record-webhook.use-case";
import { PaymentIntent } from "./domain/payment-intent";
import { PaymentEventTranslator } from "./infrastructure/payment-event-translator";
import { PrismaPaymentIntentRepository } from "./infrastructure/prisma-payment-intent-repository";
import { PrismaProcessedWebhookStore } from "./infrastructure/prisma-processed-webhook-store";
import { staticProviders } from "./test-support/static-provider-resolver";

/**
 * A provider's callback names the payment by the PROVIDER's own reference, never by our id. Our id column is a UUID, so
 * looking that reference up as an id is an error in Postgres, which no in-memory store shows.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

describe.runIf(Boolean(databaseUrl))("a provider's callback on Postgres", () => {
  const tenantId = `tenant-webhook-${crypto.randomUUID()}`;
  const clock = { now: () => new Date() };
  const idGenerator = { generate: () => crypto.randomUUID() };

  // Opened in `beforeAll`, never in the describe body: vitest runs that body even when the suite is skipped.
  function wire() {
    const prisma = createTestPrismaClient(databaseUrl);
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(prisma),
      translator: new PaymentEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "payments",
    });
    const intents = new PrismaPaymentIntentRepository({
      prisma,
      outbox,
      context: rootEventContext(idGenerator),
    });
    const deps = {
      intents,
      unitOfWork: new PrismaUnitOfWork(prisma),
      idGenerator,
      clock,
      // Paymob's shape; no callback ever calls the provider itself.
      providers: staticProviders({} as PaymentProvider, {
        settlesAtPayTime: true,
        deliversWebhooks: true,
        requiresMerchantCredentials: true,
        chargesOffSession: false,
      }),
    };
    const webhook = new RecordWebhook({
      ...deps,
      processedWebhooks: new PrismaProcessedWebhookStore(prisma),
      captureSettlement: new CapturePaymentLifecycle(deps),
    });
    return { prisma, intents, unitOfWork: deps.unitOfWork, webhook };
  }
  let db: ReturnType<typeof wire>;
  beforeAll(() => {
    db = wire();
  });
  afterAll(() => db.prisma.$disconnect());

  async function openPayment(reference: string): Promise<string> {
    const amount = Money.create(5000, "EGP");
    if (!amount.ok) throw new Error("invalid fixture");
    const intent = PaymentIntent.createIntent(
      UniqueEntityId.from(crypto.randomUUID()),
      crypto.randomUUID(),
      amount.value,
      "paymob",
    );
    intent.recordProviderIntent(reference);
    await db.unitOfWork.run((tx) => db.intents.save(intent, tenantId, tx));
    return intent.id.toString();
  }
  const paid = (reference: string) =>
    db.webhook.execute({
      tenantId,
      paymentIntentId: reference,
      provider: "paymob",
      eventId: `${reference}:captured`,
      kind: "captured",
      providerTransactionRef: `9${reference}`,
      amountMinor: 5000,
      currency: "EGP",
    });
  const reference = () => String(Math.floor(Math.random() * 1e12));

  it("a paid callback captures the payment, and a redelivery is a duplicate", async () => {
    const ref = reference();
    const id = await openPayment(ref);

    expect(await paid(ref)).toMatchObject({
      ok: true,
      value: { paymentIntentId: id, status: "captured", duplicate: false },
    });
    expect(await paid(ref)).toMatchObject({ ok: true, value: { duplicate: true } });

    const stored = await db.intents.findById(id, tenantId);
    expect(stored?.status.value).toBe("captured");
    expect(stored?.charges).toHaveLength(1);
  });

  it("a reference nobody knows is not found, not a server error", async () => {
    expect(await paid(reference())).toMatchObject({ ok: false, error: { code: "NOT_FOUND" } });
  });
});
