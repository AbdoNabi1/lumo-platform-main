import { randomUUID } from "node:crypto";
import { PrismaOutboxStore, PrismaUnitOfWork, type Database } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import { Money, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfirmCodCollection } from "../application/confirm-cod-collection.use-case";
import { CapturePaymentLifecycle } from "../application/payment-lifecycle.use-cases";
import { PaymentIntent } from "../domain/payment-intent";
import type {
  PaymentIntentRepository,
  PaymentIntentRepricer,
} from "../domain/payment-intent-repository";
import { cashOnDeliveryRegistration } from "./built-in-provider-registrations";
import { InMemoryPaymentIntentRepository } from "./in-memory-payment-intent-repository";
import { PaymentEventTranslator } from "./payment-event-translator";
import { PrismaPaymentIntentRepository } from "./prisma-payment-intent-repository";

const url = process.env["DATABASE_URL_TEST"];
const clock = { now: () => new Date("2026-12-26T00:00:00.000Z") };
const ids = { generate: () => randomUUID() };
const context = rootEventContext(ids);
const tenants: string[] = [];
let prisma: Database | undefined;

beforeAll(() => {
  if (url !== undefined) prisma = createTestPrismaClient(url);
});
afterAll(async () => {
  if (prisma === undefined) return;
  const where = { tenantId: { in: tenants } };
  await prisma.charge.deleteMany({ where });
  await prisma.paymentAttempt.deleteMany({ where });
  await prisma.paymentIntent.deleteMany({ where });
  await prisma.$disconnect();
});

const fresh = (): string => {
  const tenant = `reprice-${randomUUID()}`;
  tenants.push(tenant);
  return tenant;
};
const money = (amountMinor: number): Money => {
  const result = Money.create(amountMinor, "EGP");
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
};

interface Layer {
  readonly repo: PaymentIntentRepository & PaymentIntentRepricer;
  readonly run: <T>(work: (tx: unknown) => Promise<T>) => Promise<T>;
}
const writer = (store: ConstructorParameters<typeof OutboxWriter>[0]["store"]) =>
  new OutboxWriter({
    store,
    translator: new PaymentEventTranslator(),
    serializer: new InMemoryEventSerializer(),
    clock,
    producer: "payments",
  });
const memory = (): Layer => ({
  repo: new InMemoryPaymentIntentRepository({
    outbox: writer(new InMemoryOutboxStore()),
    context,
  }),
  run: (work) => work({}),
});
const postgres = (): Layer => {
  const db = prisma as Database;
  const unitOfWork = new PrismaUnitOfWork(db);
  return {
    repo: new PrismaPaymentIntentRepository({
      prisma: db,
      outbox: writer(new PrismaOutboxStore(db)) as never,
      context,
    }),
    run: (work) => unitOfWork.run(work),
  };
};

async function seed(layer: Layer, provider = "cod") {
  const tenant = fresh();
  const intentId = randomUUID();
  const intent = PaymentIntent.createIntent(
    UniqueEntityId.from(intentId),
    randomUUID(),
    money(5_000),
    provider,
  );
  await layer.run((tx) => layer.repo.save(intent, tenant, tx));
  const load = async () => (await layer.repo.findById(intentId, tenant)) as PaymentIntent;
  return { tenant, intentId, load };
}
const reprice = async (layer: Layer, tenant: string, intent: PaymentIntent, amount: number) => {
  intent.reprice(money(amount));
  await layer.run((tx) => layer.repo.saveRepriced(intent, tenant, tx));
};

const layers: [string, () => Layer][] = [["memory", memory]];
if (url !== undefined) layers.push(["Postgres", postgres]);

describe.each(layers)("repricing a cash payment: %s", (_name, make) => {
  let layer: Layer;
  beforeEach(() => {
    expect.hasAssertions();
    layer = make();
  });

  it("saveRepriced stores the new amount, once per version", async () => {
    const { tenant, load } = await seed(layer);
    const stale = await load();
    const version = stale.version;
    await reprice(layer, tenant, await load(), 7_000);
    expect((await load()).amount.amountMinor).toBe(7_000);
    expect((await load()).version).toBe(version + 1);
    await expect(reprice(layer, tenant, stale, 9_000)).rejects.toBeInstanceOf(ConcurrencyError);
    expect((await load()).amount.amountMinor).toBe(7_000);
  });

  it("the plain save never writes the amount", async () => {
    const { tenant, load } = await seed(layer);
    const intent = await load();
    intent.reprice(money(7_000));
    expect((await load()).amount.amountMinor).toBe(5_000);
    await layer.run((tx) => layer.repo.save(intent, tenant, tx));
    expect((await load()).amount.amountMinor).toBe(5_000);
  });

  it("refuses another shop's call", async () => {
    const { load } = await seed(layer);
    await expect(reprice(layer, fresh(), await load(), 7_000)).rejects.toBeInstanceOf(
      ConcurrencyError,
    );
    expect((await load()).amount.amountMinor).toBe(5_000);
  });

  it("refuses a payment that is being collected, also from a copy read before", async () => {
    const { tenant, load } = await seed(layer);
    const before = await load();
    const collecting = await load();
    // Postgres gives two objects; the memory store gives one, so the stale copy is taken apart here.
    const copy = PaymentIntent.reconstitute(
      before.id,
      before.orderRef,
      before.amount,
      before.status,
      [],
      [],
      before.version,
      { provider: before.provider },
    );
    collecting.prepareDirectCapture(() => randomUUID(), clock.now());
    await layer.run((tx) => layer.repo.save(collecting, tenant, tx));
    await expect(reprice(layer, tenant, copy, 7_000)).rejects.toBeInstanceOf(ConcurrencyError);
    expect((await load()).amount.amountMinor).toBe(5_000);
  });

  it("refuses an online payment even from a copy that says cash", async () => {
    const { tenant, load } = await seed(layer, "stripe");
    const real = await load();
    const posing = PaymentIntent.reconstitute(
      real.id,
      real.orderRef,
      real.amount,
      real.status,
      [],
      [],
      real.version,
      { provider: "cod" },
    );
    await expect(reprice(layer, tenant, posing, 7_000)).rejects.toBeInstanceOf(ConcurrencyError);
    expect((await load()).amount.amountMinor).toBe(5_000);
  });
});

describe.runIf(url !== undefined)("repricing against a cash confirmation (Postgres)", () => {
  let layer: Layer;
  beforeEach(() => {
    expect.hasAssertions();
    layer = postgres();
  });

  const confirmer = () => {
    const unitOfWork = new PrismaUnitOfWork(prisma as Database);
    const providers = { capabilitiesOf: () => cashOnDeliveryRegistration().capabilities };
    const deps = { intents: layer.repo, unitOfWork, idGenerator: ids, clock };
    return new ConfirmCodCollection({
      ...deps,
      providers,
      captureSettlement: new CapturePaymentLifecycle({
        ...deps,
        providers: providers as never,
      }),
    });
  };

  async function race(first: "reprice" | "confirm") {
    const { tenant, intentId, load } = await seed(layer);
    const edit = async () => {
      await layer.run(async (tx) => {
        const intent = (await layer.repo.findById(intentId, tenant, tx)) as PaymentIntent;
        intent.reprice(money(7_000));
        await layer.repo.saveRepriced(intent, tenant, tx);
      });
      return "repriced";
    };
    const collect = async () => {
      const result = await confirmer().execute({
        tenantId: tenant,
        paymentIntentId: intentId,
        collectedAmountMinor: 5_000,
        currency: "EGP",
      });
      if (!result.ok) throw result.error;
      return "collected";
    };
    const sides = first === "reprice" ? [edit, collect] : [collect, edit];
    const results = await Promise.allSettled(sides.map((side) => side()));
    const won = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    return { won, after: await load() };
  }

  it.each(["reprice", "confirm"] as const)(
    "started at once, %s first: one wins and no captured charge differs from the amount",
    async (first) => {
      for (let round = 0; round < 5; round += 1) {
        const { won, after } = await race(first);
        expect(won).toHaveLength(1);
        const charged = after.charges.map((charge) => charge.amount.amountMinor);
        if (won[0] === "repriced") {
          expect([after.status.value, after.amount.amountMinor, charged]).toEqual([
            "created",
            7_000,
            [],
          ]);
        } else {
          expect([after.status.value, after.amount.amountMinor, charged]).toEqual([
            "captured",
            5_000,
            [5_000],
          ]);
        }
      }
    },
  );

  it("a confirmation that commits between the edit's read and write makes the edit fail", async () => {
    const { tenant, intentId, load } = await seed(layer);
    const read = await load();
    const confirmed = await confirmer().execute({
      tenantId: tenant,
      paymentIntentId: intentId,
      collectedAmountMinor: 5_000,
      currency: "EGP",
    });
    expect(confirmed.ok).toBe(true);
    await expect(reprice(layer, tenant, read, 7_000)).rejects.toBeInstanceOf(ConcurrencyError);
    expect((await load()).amount.amountMinor).toBe(5_000);
  });

  it("an edit that commits first makes the old cash sum refused", async () => {
    const { tenant, intentId, load } = await seed(layer);
    await reprice(layer, tenant, await load(), 7_000);
    const confirmed = await confirmer().execute({
      tenantId: tenant,
      paymentIntentId: intentId,
      collectedAmountMinor: 5_000,
      currency: "EGP",
    });
    expect(confirmed.ok).toBe(false);
    expect((await load()).status.value).toBe("created");
  });
});
