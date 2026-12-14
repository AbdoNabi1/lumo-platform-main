import { beforeEach, describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, PrismaUnitOfWork, type TransactionClient } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import { FulfillmentItem } from "../domain/value-objects/fulfillment-item";
import { FulfillmentStatus } from "../domain/value-objects/fulfillment-status";
import { FulfillmentEventTranslator } from "./fulfillment-event-translator";
import { PrismaFulfillmentOrderRepository } from "./prisma-fulfillment-order-repository";

/**
 * Wave 3b-1b T2-B — real PostgreSQL coverage for the fulfilment repository's new columns
 * (`manual_carrier_name`, `tracking_url`, `dispatched_at`), the item refs in the JSON column,
 * `findAllByOrderRef` tenant isolation under a role that REALLY enforces RLS, and the atomicity of
 * the dispatch marker with status and outbox (a failed save leaves none of them behind).
 *
 *   DATABASE_URL_TEST=postgresql://lumo:***@localhost:5432/lumo_test pnpm --filter @platform/fulfillment test
 *
 * Skipped without `DATABASE_URL_TEST`; CI's db-integration job runs it (and the count must be non-zero).
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

const TABLES = [
  { schema: "fulfillment", table: "fulfillment_orders" },
  { schema: "fulfillment", table: "fulfillment_attempts" },
] as const;

beforeEach(() => {
  expect.hasAssertions();
});

function unwrap<T>(result: { ok: boolean; value?: T }): T {
  if (!result.ok || result.value === undefined) throw new Error("test setup: invalid value");
  return result.value;
}

describe.runIf(Boolean(databaseUrl))("PrismaFulfillmentOrderRepository (integration)", () => {
  const T1 = new Date("2026-12-13T10:00:00.000Z");
  const T2 = new Date("2026-12-13T11:00:00.000Z");
  const clock: Clock = { now: () => T1 };
  const ids: IdGenerator = { generate: () => crypto.randomUUID() };

  function wire(failOutbox = false) {
    const prisma = createTestPrismaClient(databaseUrl);
    const outbox = new OutboxWriter<TransactionClient>({
      store: new PrismaOutboxStore(prisma),
      translator: new FulfillmentEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "fulfillment",
    });
    const failing = {
      write: () => Promise.reject(new Error("outbox down")),
    } as unknown as OutboxWriter<TransactionClient>;
    const repository = new PrismaFulfillmentOrderRepository({
      prisma,
      outbox: failOutbox ? failing : outbox,
      context: rootEventContext(ids),
    });
    return { prisma, repository, unitOfWork: new PrismaUnitOfWork(prisma) };
  }

  function newOrder(
    orderRef: string,
    refs: { orderItemRef?: string; variantRef?: string } = {},
  ): FulfillmentOrder {
    const product = unwrap(ProductRef.create(crypto.randomUUID()));
    const item = unwrap(FulfillmentItem.create(product, 2, refs));
    return FulfillmentOrder.create(UniqueEntityId.from(ids.generate()), orderRef, [item]);
  }

  /** Persists a fresh aggregate and reloads it, so the next mutation starts from a stored version. */
  async function persisted(
    ctx: ReturnType<typeof wire>,
    tenantId: string,
    order: FulfillmentOrder,
  ): Promise<FulfillmentOrder> {
    await ctx.unitOfWork.run(async (tx) => ctx.repository.save(order, tenantId, tx));
    const loaded = await ctx.repository.findById(order.id.toString(), tenantId);
    if (loaded === null) throw new Error("test setup: saved order not found");
    return loaded;
  }

  function walkToPackingCompleted(order: FulfillmentOrder): void {
    order.transition("reservation_requested", ids.generate(), T1);
    order.transition("confirmed", ids.generate(), T1);
    order.transition("picking_started", ids.generate(), T1);
    order.transition("picking_completed", ids.generate(), T1);
    order.transition("packing_started", ids.generate(), T1);
    order.transition("packing_completed", ids.generate(), T1);
  }

  it("round-trips the manual carrier name, tracking URL and dispatch marker", async () => {
    const ctx = wire();
    const tenantId = crypto.randomUUID();
    const order = FulfillmentOrder.reconstitute(
      UniqueEntityId.from(ids.generate()),
      crypto.randomUUID(),
      [unwrap(FulfillmentItem.create(unwrap(ProductRef.create(crypto.randomUUID())), 1))],
      FulfillmentStatus.from("shipment_dispatched"),
      0,
      {
        manualCarrierName: "Local Courier",
        trackingUrl: "https://track.example/1",
        dispatchedAt: T1,
      },
    );

    const loaded = await persisted(ctx, tenantId, order);

    expect(loaded.manualCarrierName).toBe("Local Courier");
    expect(loaded.trackingUrl).toBe("https://track.example/1");
    expect(loaded.dispatchedAt).toEqual(T1);
    expect(loaded.status.value).toBe("shipment_dispatched");
    await ctx.prisma.$disconnect();
  });

  it("a status-only save keeps all three columns (the update never drops them)", async () => {
    const ctx = wire();
    const tenantId = crypto.randomUUID();
    const seeded = FulfillmentOrder.reconstitute(
      UniqueEntityId.from(ids.generate()),
      crypto.randomUUID(),
      [unwrap(FulfillmentItem.create(unwrap(ProductRef.create(crypto.randomUUID())), 1))],
      FulfillmentStatus.from("shipment_dispatched"),
      0,
      {
        manualCarrierName: "Local Courier",
        trackingUrl: "https://track.example/1",
        dispatchedAt: T1,
      },
    );
    const stored = await persisted(ctx, tenantId, seeded);

    stored.transition("in_transit", ids.generate(), T2);
    await ctx.unitOfWork.run(async (tx) => ctx.repository.save(stored, tenantId, tx));
    const reloaded = await ctx.repository.findById(stored.id.toString(), tenantId);

    expect(reloaded?.status.value).toBe("in_transit");
    expect(reloaded?.manualCarrierName).toBe("Local Courier");
    expect(reloaded?.trackingUrl).toBe("https://track.example/1");
    expect(reloaded?.dispatchedAt).toEqual(T1);
    await ctx.prisma.$disconnect();
  });

  it("stamps dispatched_at in the same save as the status and the outbox event", async () => {
    const ctx = wire();
    const tenantId = crypto.randomUUID();
    const stored = await persisted(ctx, tenantId, newOrder(crypto.randomUUID()));
    walkToPackingCompleted(stored);
    stored.transition("shipment_dispatched", ids.generate(), T2);

    await ctx.unitOfWork.run(async (tx) => ctx.repository.save(stored, tenantId, tx));
    const reloaded = await ctx.repository.findById(stored.id.toString(), tenantId);
    const events = await ctx.prisma.outboxEntry.findMany({ where: { key: stored.id.toString() } });

    expect(reloaded?.status.value).toBe("shipment_dispatched");
    expect(reloaded?.dispatchedAt).toEqual(T2);
    expect(events.length).toBeGreaterThanOrEqual(1);
    await ctx.prisma.$disconnect();
  });

  it("a failed save (outbox write throws) rolls back status, marker and outbox rows together", async () => {
    const good = wire();
    const bad = wire(true);
    const tenantId = crypto.randomUUID();
    const stored = await persisted(good, tenantId, newOrder(crypto.randomUUID()));
    walkToPackingCompleted(stored);
    await good.unitOfWork.run(async (tx) => good.repository.save(stored, tenantId, tx));
    const before = await good.repository.findById(stored.id.toString(), tenantId);
    const outboxBefore = await good.prisma.outboxEntry.count({
      where: { key: stored.id.toString() },
    });
    if (before === null) throw new Error("test setup: order missing");
    before.transition("shipment_dispatched", ids.generate(), T2);

    await expect(
      bad.unitOfWork.run(async (tx) => bad.repository.save(before, tenantId, tx)),
    ).rejects.toThrow("outbox down");
    const after = await good.repository.findById(stored.id.toString(), tenantId);

    expect(after?.status.value).toBe("packing_completed");
    expect(after?.dispatchedAt).toBeUndefined();
    expect(after?.version).toBe(stored.version + 1);
    expect(await good.prisma.outboxEntry.count({ where: { key: stored.id.toString() } })).toBe(
      outboxBefore,
    );
    await good.prisma.$disconnect();
    await bad.prisma.$disconnect();
  });

  it("round-trips the item refs in the JSON column, and a legacy item stays ref-less", async () => {
    const ctx = wire();
    const tenantId = crypto.randomUUID();
    const withRefs = await persisted(
      ctx,
      tenantId,
      newOrder(crypto.randomUUID(), { orderItemRef: "line-1", variantRef: "variant-red" }),
    );
    const legacy = await persisted(ctx, tenantId, newOrder(crypto.randomUUID()));

    expect(withRefs.items[0]?.orderItemRef).toBe("line-1");
    expect(withRefs.items[0]?.variantRef).toBe("variant-red");
    expect(legacy.items[0]?.orderItemRef).toBeUndefined();
    expect(legacy.items[0]?.variantRef).toBeUndefined();
    const raw = await ctx.prisma.fulfillmentOrder.findUnique({
      where: { id: legacy.id.toString() },
    });
    const rawItem = (raw?.items as Record<string, unknown>[])[0];
    expect(rawItem).toBeDefined();
    // The legacy item keeps its existing productRef/quantity and carries neither new optional key.
    expect(rawItem?.productRef).toEqual(expect.any(String));
    expect(rawItem?.quantity).toEqual(expect.any(Number));
    expect(Object.prototype.hasOwnProperty.call(rawItem, "orderItemRef")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(rawItem, "variantRef")).toBe(false);
    await ctx.prisma.$disconnect();
  });

  it("findAllByOrderRef returns every fulfilment of the order oldest first, per tenant", async () => {
    const ctx = wire();
    const tenantA = crypto.randomUUID();
    const tenantB = crypto.randomUUID();
    const orderRef = crypto.randomUUID();
    const first = await persisted(ctx, tenantA, newOrder(orderRef));
    await persisted(ctx, tenantA, newOrder(crypto.randomUUID()));
    // A later row for the same order ref (createdAt defaults to now()): a short pause keeps order stable.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await persisted(ctx, tenantA, newOrder(orderRef));
    const otherTenant = await persisted(ctx, tenantB, newOrder(orderRef));

    const ofA = await ctx.repository.findAllByOrderRef(orderRef, tenantA);
    const ofB = await ctx.repository.findAllByOrderRef(orderRef, tenantB);

    expect(ofA.map((order) => order.id.toString())).toEqual([
      first.id.toString(),
      second.id.toString(),
    ]);
    expect(ofB.map((order) => order.id.toString())).toEqual([otherTenant.id.toString()]);
    await ctx.prisma.$disconnect();
  });

  it("findById is tenant-scoped (another tenant's id is null) and a MALFORMED id is not a normal 'not found'", async () => {
    const ctx = wire();
    const tenantA = crypto.randomUUID();
    const tenantB = crypto.randomUUID();
    const mine = await persisted(ctx, tenantA, newOrder(crypto.randomUUID()));

    expect((await ctx.repository.findById(mine.id.toString(), tenantA))?.id.toString()).toBe(
      mine.id.toString(),
    );
    expect(await ctx.repository.findById(mine.id.toString(), tenantB)).toBeNull();
    expect(await ctx.repository.findById(crypto.randomUUID(), tenantA)).toBeNull();
    // The `id` column is a uuid: Postgres rejects a malformed one, so the admin route pre-checks the id and
    // answers 404 BEFORE this call (`GET /fulfillments/:fulfillmentOrderId`). Pinned so the pre-check is
    // known to be load-bearing rather than redundant.
    await expect(ctx.repository.findById("not-a-uuid", tenantA)).rejects.toThrow();
    await ctx.prisma.$disconnect();
  });

  it("findAllByOrderRefs groups every fulfilment per order oldest first, per tenant, without attempts", async () => {
    const ctx = wire();
    const tenantA = crypto.randomUUID();
    const tenantB = crypto.randomUUID();
    const order1 = crypto.randomUUID();
    const order2 = crypto.randomUUID();
    const order3 = crypto.randomUUID();
    const withAttempts = newOrder(order1);
    withAttempts.requestReservation(ids.generate(), T1);
    withAttempts.failReservation("no stock", ids.generate(), T1);
    const a1 = await persisted(ctx, tenantA, withAttempts);
    await persisted(ctx, tenantA, newOrder(order2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const a2 = await persisted(ctx, tenantA, newOrder(order1));
    const b1 = await persisted(ctx, tenantB, newOrder(order1));

    const ofA = await ctx.repository.findAllByOrderRefs([order1, order2, order3, order1], tenantA);
    const ofB = await ctx.repository.findAllByOrderRefs([order1, order3], tenantB);

    expect([...ofA.keys()].sort()).toEqual([order1, order2].sort());
    expect(ofA.get(order1)?.map((order) => order.id.toString())).toEqual([
      a1.id.toString(),
      a2.id.toString(),
    ]);
    expect(ofA.has(order3)).toBe(false);
    expect([...ofB.keys()]).toEqual([order1]);
    expect(ofB.get(order1)?.map((order) => order.id.toString())).toEqual([b1.id.toString()]);
    // The batch accounting read carries no attempt log; the detail read still does.
    expect(a1.attempts.length).toBeGreaterThan(0);
    expect(ofA.get(order1)?.[0]?.attempts).toEqual([]);
    expect((await ctx.repository.findAllByOrderRefs([], tenantA)).size).toBe(0);
    await ctx.prisma.$disconnect();
  });

  it("breaks created_at ties by id in every ordered read (oldest first, newest = highest id)", async () => {
    const ctx = wire();
    const tenantId = crypto.randomUUID();
    const orderRef = crypto.randomUUID();
    const stored: FulfillmentOrder[] = [];
    for (let index = 0; index < 4; index += 1) {
      stored.push(await persisted(ctx, tenantId, newOrder(orderRef)));
    }
    // Identical timestamps (what one transaction stamps): only the id may decide the order.
    await ctx.prisma.$executeRawUnsafe(
      "UPDATE fulfillment.fulfillment_orders SET created_at = '2026-12-13T10:00:00Z' WHERE order_ref = $1",
      orderRef,
    );
    const ascending = stored.map((order) => order.id.toString()).sort();

    const all = await ctx.repository.findAllByOrderRef(orderRef, tenantId);
    const batch = await ctx.repository.findAllByOrderRefs([orderRef], tenantId);
    const newest = await ctx.repository.findByOrderRef(orderRef, tenantId);
    const newestOfBatch = await ctx.repository.findByOrderRefs([orderRef], tenantId);

    expect(all.map((order) => order.id.toString())).toEqual(ascending);
    expect(batch.get(orderRef)?.map((order) => order.id.toString())).toEqual(ascending);
    expect(newest?.id.toString()).toBe(ascending.at(-1));
    expect(newestOfBatch.get(orderRef)?.id.toString()).toBe(ascending.at(-1));
    await ctx.prisma.$disconnect();
  });

  it("findAllByOrderRefs under a role that really enforces RLS sees only its own tenant", async () => {
    const ctx = wire();
    const tenantA = crypto.randomUUID();
    const tenantB = crypto.randomUUID();
    const orderRef = crypto.randomUUID();
    const mine = await persisted(ctx, tenantA, newOrder(orderRef));
    await persisted(ctx, tenantB, newOrder(orderRef));

    const asA = await runWithRlsEnforced(ctx.prisma, tenantA, TABLES, (tx) =>
      ctx.repository.findAllByOrderRefs([orderRef], tenantA, tx),
    );
    // Scoped as B but asking for A's rows by A's tenant id: the policy hides them.
    const bAskingForA = await runWithRlsEnforced(ctx.prisma, tenantB, TABLES, (tx) =>
      ctx.repository.findAllByOrderRefs([orderRef], tenantA, tx),
    );

    expect(asA.get(orderRef)?.map((order) => order.id.toString())).toEqual([mine.id.toString()]);
    expect(bAskingForA.size).toBe(0);
    await ctx.prisma.$disconnect();
  });

  it("under a role that really enforces RLS, a scoped read sees only its own tenant's fulfilments", async () => {
    const ctx = wire();
    const tenantA = crypto.randomUUID();
    const tenantB = crypto.randomUUID();
    const orderRef = crypto.randomUUID();
    const mine = await persisted(ctx, tenantA, newOrder(orderRef));
    await persisted(ctx, tenantB, newOrder(orderRef));

    const asA = await runWithRlsEnforced(ctx.prisma, tenantA, TABLES, (tx) =>
      ctx.repository.findAllByOrderRef(orderRef, tenantA, tx),
    );
    // Scoped as B but asking for A's rows by A's tenant id: the policy hides them.
    const bAskingForA = await runWithRlsEnforced(ctx.prisma, tenantB, TABLES, (tx) =>
      ctx.repository.findAllByOrderRef(orderRef, tenantA, tx),
    );

    expect(asA.map((order) => order.id.toString())).toEqual([mine.id.toString()]);
    expect(bAskingForA).toEqual([]);
    await ctx.prisma.$disconnect();
  });
});
