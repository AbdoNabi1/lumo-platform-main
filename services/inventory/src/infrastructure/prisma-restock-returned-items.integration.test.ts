import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import {
  lockOrderForStock,
  PrismaOutboxStore,
  type Database,
  type TransactionClient,
} from "@platform/db";
import { createTestPrismaClient, runWithRlsRoleUnscoped } from "@platform/db/testing";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import type { TenantUnitOfWork } from "../application/ports/tenant-unit-of-work";
import {
  RestockReturnedItems,
  type RestockReturnedItemsInput,
} from "../application/restock-returned-items.use-case";
import type { InventoryAdjustmentLog } from "../domain/inventory-adjustment-log";
import { InventoryItem } from "../domain/inventory-item";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import { RestockRefusalError } from "../domain/restock-errors";
import { STOCK_QUANTITY_MAX, type InventoryAdjustmentAppend } from "../domain/stock-adjustment";
import { Quantity } from "../domain/value-objects/quantity";
import { WarehouseId } from "../domain/value-objects/warehouse-id";
import { InventoryEventTranslator } from "./inventory-event-translator";
import { PrismaInventoryAdjustmentLog } from "./prisma-inventory-adjustment-log";
import { PrismaInventoryItemRepository } from "./prisma-inventory-item-repository";
import { PrismaTenantUnitOfWork } from "./prisma-tenant-unit-of-work";

/**
 * Wave 3b-1b-3 / T1b — `RestockReturnedItems` on REAL PostgreSQL (CI only: the job `Migrations + Prisma repository
 * integration` sets `DATABASE_URL_TEST`; skipped everywhere else, so a skipped run proves nothing).
 *
 * Seeded by copying `prisma-commit-fulfillment-stock.integration.test.ts` (same tables, same units of work):
 *  - `PrismaTenantUnitOfWork` over the (superuser) test connection for atomicity / constraints / concurrency;
 *  - an enforcing unit of work (NOBYPASSRLS probe role, `app.tenant_id` initially UNSET) for the RLS case.
 * Every run takes `lockOrderForStock` first, as the Returns coordinator does, EXCEPT the race case, which removes the
 * order lock on purpose to prove the claim itself (the partial unique key) is what serialises two restocks.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const TABLES = [
  { schema: "inventory", table: "inventory_items" },
  { schema: "inventory", table: "reservations" },
  { schema: "inventory", table: "inventory_adjustments" },
  { schema: "platform", table: "outbox" },
  { schema: "orders", table: "orders" },
  { schema: "orders", table: "order_events" },
] as const;
const LONG = { timeoutMs: 30_000, maxWaitMs: 10_000 } as const;

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class EnforcedTenantUnitOfWork implements TenantUnitOfWork {
  constructor(private readonly prisma: Database) {}

  run<T>(_tenantId: string, work: (tx: unknown) => Promise<T>): Promise<T> {
    return runWithRlsRoleUnscoped(this.prisma, TABLES, (tx) => work(tx), LONG);
  }
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: Error }): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.error.message}`);
  return result.value;
}

describe.runIf(Boolean(databaseUrl))("RestockReturnedItems (integration)", () => {
  const clock: Clock = { now: () => new Date() };
  const ids: IdGenerator = { generate: () => crypto.randomUUID() };
  // describe.runIf still collects its body when skipped, so nothing may connect (or throw) at collection time.
  let prisma: Database;
  let fresh: Database;
  const tenants: string[] = [];
  let tenantA = "";
  let tenantB = "";
  let orderRef = "";
  let productId = "";
  let returnId = "";
  const variantA = "00000000-0000-4000-8000-000000000011";
  /** itemId → the warehouse the seeded row lives in (a ledger row must name the row's own warehouse). */
  const warehouseOf = new Map<string, string>();
  const lineRef = (n: number) =>
    `00000000-0000-4000-8000-0000000007${n.toString(16).padStart(2, "0")}`;

  function stores() {
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(prisma),
      translator: new InventoryEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "inventory",
    });
    return {
      items: new PrismaInventoryItemRepository({ prisma, outbox, context: rootEventContext(ids) }),
      adjustments: new PrismaInventoryAdjustmentLog({ prisma }),
    };
  }

  const superuserUow = () => new PrismaTenantUnitOfWork(prisma, LONG);

  function restocker(
    overrides: { items?: InventoryItemRepository; adjustments?: InventoryAdjustmentLog } = {},
  ) {
    const base = stores();
    return new RestockReturnedItems({
      items: overrides.items ?? base.items,
      adjustments: overrides.adjustments ?? base.adjustments,
      idGenerator: ids,
      clock,
      newHistoryId: () => crypto.randomUUID(),
    });
  }

  /** One locked tenant transaction (the coordinator's shape): order lock first, then `executeIn`. */
  function runLocked(
    restock: RestockReturnedItems,
    request: RestockReturnedItemsInput,
    options: { enforced?: boolean; lock?: boolean } = {},
  ) {
    const uow: TenantUnitOfWork =
      options.enforced === true ? new EnforcedTenantUnitOfWork(prisma) : superuserUow();
    return uow.run(request.tenantId, async (tx) => {
      if (options.lock !== false) {
        await lockOrderForStock(tx as TransactionClient, request.tenantId, request.orderRef);
      }
      return restock.executeIn(request, tx);
    });
  }

  function input(
    lines: RestockReturnedItemsInput["lines"],
    extra: Partial<RestockReturnedItemsInput> = {},
  ): RestockReturnedItemsInput {
    return {
      tenantId: tenantA,
      orderRef,
      orderRefAliases: [orderRef],
      returnRequestId: returnId,
      actorId: "staff-itest",
      lines,
      orderLineIdentities: [{ productId, variantId: variantA }],
      ...extra,
    };
  }

  const line = (
    n: number,
    quantity: number,
    over: Partial<RestockReturnedItemsInput["lines"][number]> = {},
  ): RestockReturnedItemsInput["lines"][number] => ({
    lineRef: lineRef(n),
    productId,
    variantId: variantA,
    quantity,
    itemId: null,
    ...over,
  });

  async function seedOrder(tenantId: string): Promise<string> {
    const id = crypto.randomUUID();
    await prisma.order.create({
      data: {
        id,
        tenantId,
        orderNumber: `ITEST-${id.slice(0, 8)}`,
        customerRef: "customer-itest",
        currency: "EGP",
      },
    });
    return id;
  }

  /** A stocked row (one warehouse each), written through the real repository (events included). */
  async function seedItem(
    onHand: number,
    where: { warehouseId: string; variantId: string | null; tenantId?: string } = {
      warehouseId: `wh-itest-${crypto.randomUUID()}`,
      variantId: variantA,
    },
  ): Promise<string> {
    const tenantId = where.tenantId ?? tenantA;
    const product = ProductRef.create(productId);
    const warehouse = WarehouseId.create(where.warehouseId);
    const stocked = Quantity.create(onHand);
    if (!product.ok || !warehouse.ok || !stocked.ok) throw new Error("fixture");
    const id = crypto.randomUUID();
    const item = InventoryItem.create(
      UniqueEntityId.from(id),
      product.value,
      warehouse.value,
      where.variantId,
    );
    item.receive(stocked.value, crypto.randomUUID(), new Date());
    await superuserUow().run(tenantId, (tx) => stores().items.save(item, tenantId, tx));
    warehouseOf.set(id, where.warehouseId);
    return id;
  }

  /** The deduction a return takes back: a real `order_shipment` row claimed through the real log. */
  async function shipped(
    itemId: string,
    quantity: number,
    over: Partial<InventoryAdjustmentAppend> = {},
  ): Promise<void> {
    const entry: InventoryAdjustmentAppend = {
      id: crypto.randomUUID(),
      tenantId: tenantA,
      itemId,
      productRef: productId,
      variantRef: variantA,
      warehouseId: warehouseOf.get(itemId) ?? "wh-unknown",
      kind: "order_shipment",
      reason: "correction",
      delta: -quantity,
      onHandAfter: 0,
      reservedAfter: 0,
      actorId: null,
      note: null,
      orderRef,
      fulfillmentOrderId: crypto.randomUUID(),
      ...over,
    };
    const claimed = await superuserUow().run(entry.tenantId, (tx) =>
      stores().adjustments.claimOrderShipment(entry, entry.tenantId, tx),
    );
    expect(claimed).toBe(true);
  }

  /** What a brand-new session sees for one stock row: the row, its `order_return` ledger rows and its outbox rows. */
  async function seen(itemId: string, inTenant = tenantA) {
    const [item, returns, outbox] = await Promise.all([
      fresh.inventoryItem.findFirst({ where: { id: itemId, tenantId: inTenant } }),
      fresh.inventoryAdjustment.findMany({
        where: { itemId, tenantId: inTenant, kind: "order_return" },
      }),
      fresh.outboxEntry.findMany({ where: { key: itemId } }),
    ]);
    return { item, returns, outbox };
  }

  /** The adjustments port with `findOrderLedger` replaced (everything else delegates to the real adapter). */
  function withLedgerHook(
    real: InventoryAdjustmentLog,
    afterRead: () => Promise<void>,
  ): InventoryAdjustmentLog {
    return {
      record: (entries, tenantId, tx) => real.record(entries, tenantId, tx),
      list: (query, tenantId, tx) => real.list(query, tenantId, tx),
      findOrderShipments: (fulfillmentOrderId, tenantId, tx) =>
        real.findOrderShipments(fulfillmentOrderId, tenantId, tx),
      claimOrderShipment: (entry, tenantId, tx) => real.claimOrderShipment(entry, tenantId, tx),
      claimOrderReturn: (entry, tenantId, tx) => real.claimOrderReturn(entry, tenantId, tx),
      claimOrderRefund: (entry, tenantId, tx) => real.claimOrderRefund(entry, tenantId, tx),
      findOrderLedger: async (tenantId, orderRefs, tx) => {
        const rows = await real.findOrderLedger(tenantId, orderRefs, tx);
        await afterRead();
        return rows;
      },
    };
  }

  beforeAll(() => {
    prisma = createTestPrismaClient(databaseUrl);
    fresh = createTestPrismaClient(databaseUrl);
  });

  beforeEach(async () => {
    expect.hasAssertions();
    tenantA = `tenant-itest-rst-a-${crypto.randomUUID()}`;
    tenantB = `tenant-itest-rst-b-${crypto.randomUUID()}`;
    tenants.push(tenantA, tenantB);
    orderRef = await seedOrder(tenantA);
    productId = crypto.randomUUID();
    returnId = crypto.randomUUID();
  });

  afterAll(async () => {
    for (const tenantId of tenants) {
      await prisma.inventoryAdjustment.deleteMany({ where: { tenantId } });
      await prisma.reservation.deleteMany({ where: { tenantId } });
      await prisma.inventoryItem.deleteMany({ where: { tenantId } });
      await prisma.outboxEntry.deleteMany({ where: { tenantId } });
      await prisma.orderEvent.deleteMany({ where: { tenantId } });
      await prisma.order.deleteMany({ where: { tenantId } });
    }
    await prisma.$disconnect();
    await fresh.$disconnect();
  });

  it("two rows: stock, order_return ledger rows and outbox events commit together under the order lock; a fresh session sees all of them", async () => {
    const a = await seedItem(10);
    const b = await seedItem(4);
    await shipped(a, 3);
    await shipped(b, 4);
    const [beforeA, beforeB] = [await seen(a), await seen(b)];

    const result = unwrap(
      await runLocked(restocker(), input([line(1, 2, { itemId: a }), line(2, 3, { itemId: b })])),
    );

    expect(result.outcomes.map((o) => [o.applied, o.outcome])).toEqual([
      [2, "restocked"],
      [3, "restocked"],
    ]);
    expect(result.rows.map((r) => r.itemId)).toEqual([a, b].sort());
    const [afterA, afterB] = [await seen(a), await seen(b)];
    expect(afterA.item).toMatchObject({
      onHand: 12,
      reserved: 0,
      version: (beforeA.item?.version ?? 0) + 1,
    });
    expect(afterB.item).toMatchObject({
      onHand: 7,
      version: (beforeB.item?.version ?? 0) + 1,
    });
    for (const [after, before, quantity, onHand] of [
      [afterA, beforeA, 2, 12],
      [afterB, beforeB, 3, 7],
    ] as const) {
      expect(after.returns).toHaveLength(1);
      expect(after.returns[0]).toMatchObject({
        kind: "order_return",
        reason: "return_restock",
        delta: quantity,
        onHandAfter: onHand,
        reservedAfter: 0,
        actorId: "staff-itest",
        orderRef,
        returnRequestId: returnId,
        fulfillmentOrderId: null,
        variantRef: variantA,
      });
      expect(after.outbox).toHaveLength(before.outbox.length + 1);
    }
  });

  it("under the enforcing NOBYPASSRLS role (tenant initially unset) tenant A restocks, and tenant B's ledger of the same order ref proves nothing", async () => {
    const a = await seedItem(10);
    await shipped(a, 3);
    // tenant B shipped the same order ref from its own row: invisible to tenant A, and tenant B's units are not A's
    const bItem = await seedItem(10, {
      warehouseId: `wh-itest-${crypto.randomUUID()}`,
      variantId: variantA,
      tenantId: tenantB,
    });
    await shipped(bItem, 9, { tenantId: tenantB });

    const result = unwrap(await runLocked(restocker(), input([line(1, 5)]), { enforced: true }));

    expect(result.outcomes[0]).toMatchObject({ applied: 3, outcome: "capped", itemId: a });
    expect((await seen(a)).item?.onHand).toBe(13);
    expect((await seen(bItem, tenantB)).returns).toEqual([]);
    expect((await seen(bItem, tenantB)).item?.onHand).toBe(10);
  });

  it("the same return a second time is refused as return_already_ledgered and adds no row, no stock and no event", async () => {
    const a = await seedItem(10);
    await shipped(a, 3);
    unwrap(await runLocked(restocker(), input([line(1, 2)])));
    const before = await seen(a);

    const replay = await runLocked(restocker(), input([line(1, 2)]));

    expect(replay.ok).toBe(false);
    if (!replay.ok) {
      expect(replay.error).toBeInstanceOf(RestockRefusalError);
      expect((replay.error as RestockRefusalError).lines).toEqual([
        { lineRef: lineRef(1), reason: "return_already_ledgered" },
      ]);
    }
    const after = await seen(a);
    expect(after.item).toMatchObject({ onHand: 12, version: before.item?.version });
    expect(after.returns).toHaveLength(1);
    expect(after.outbox).toHaveLength(before.outbox.length);
  });

  it("an order_return of ANOTHER return reduces what is left: a 2nd return is capped to the remainder", async () => {
    const a = await seedItem(10);
    await shipped(a, 4);
    unwrap(await runLocked(restocker(), input([line(1, 3)])));

    const second = unwrap(
      await runLocked(restocker(), input([line(1, 3)], { returnRequestId: crypto.randomUUID() })),
    );

    expect(second.outcomes[0]).toMatchObject({ requested: 3, applied: 1, outcome: "capped" });
    expect((await seen(a)).item?.onHand).toBe(14);
    expect((await seen(a)).returns).toHaveLength(2);
  });

  it("a save that throws after the first item rolls back claims, balances and outbox rows of both items", async () => {
    const a = await seedItem(10);
    const b = await seedItem(4);
    await shipped(a, 3);
    await shipped(b, 4);
    const before = [await seen(a), await seen(b)];
    const base = stores();
    let saves = 0;
    const items: InventoryItemRepository = Object.create(base.items) as InventoryItemRepository;
    items.save = async (item, tenantId, tx) => {
      saves += 1;
      if (saves === 2) throw new Error("boom after the first save");
      await base.items.save(item, tenantId, tx);
    };

    await expect(
      runLocked(
        restocker({ items }),
        input([line(1, 2, { itemId: a }), line(2, 3, { itemId: b })]),
      ),
    ).rejects.toThrow("boom after the first save");

    expect(saves).toBe(2);
    const after = [await seen(a), await seen(b)];
    expect(after.map((s) => s.item?.onHand)).toEqual([10, 4]);
    expect(after.map((s) => s.item?.version)).toEqual(before.map((s) => s.item?.version));
    expect(after.map((s) => s.returns)).toEqual([[], []]);
    expect(after.map((s) => s.outbox.length)).toEqual(before.map((s) => s.outbox.length));
  });

  it("a CAS ConcurrencyError at the save (manual interference) rolls the claims back and writes nothing", async () => {
    const a = await seedItem(10);
    await shipped(a, 3);
    const base = stores();
    const items: InventoryItemRepository = Object.create(base.items) as InventoryItemRepository;
    items.findByProduct = async (product, tenantId, tx) => {
      const rows = await base.items.findByProduct(product, tenantId, tx);
      // another session edits the row after the snapshot was read: the version moves on
      await fresh.inventoryItem.update({ where: { id: a }, data: { version: { increment: 1 } } });
      return rows;
    };
    const before = await seen(a);

    await expect(runLocked(restocker({ items }), input([line(1, 2)]))).rejects.toBeInstanceOf(
      ConcurrencyError,
    );

    const after = await seen(a);
    expect(after.returns).toEqual([]);
    expect(after.item?.onHand).toBe(10);
    expect(after.item?.version).toBe((before.item?.version ?? 0) + 1);
    expect(after.outbox).toHaveLength(before.outbox.length);
  });

  it("two real concurrent restocks of ONE return (no order lock): exactly one wins; the loser's claim collides on the unique key, throws, and leaves nothing behind", async () => {
    const a = await seedItem(10);
    await shipped(a, 5);
    const before = await seen(a);
    // Both transactions read the ledger BEFORE either claims: neither sees the other's row, both plan the same write.
    const bothRead = deferred();
    let reads = 0;
    const racing = () =>
      restocker({
        adjustments: withLedgerHook(stores().adjustments, async () => {
          reads += 1;
          if (reads === 2) bothRead.resolve();
          await bothRead.promise;
        }),
      });

    const settled = await Promise.allSettled([
      runLocked(racing(), input([line(1, 2)]), { lock: false }),
      runLocked(racing(), input([line(1, 2)]), { lock: false }),
    ]);

    const winners = settled.filter((s) => s.status === "fulfilled");
    const losers = settled.filter((s) => s.status === "rejected");
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(String((losers[0] as PromiseRejectedResult).reason)).toMatch(/order_return claim lost/);
    const after = await seen(a);
    expect(after.returns).toHaveLength(1);
    expect(after.item).toMatchObject({ onHand: 12, version: (before.item?.version ?? 0) + 1 });
    expect(after.outbox).toHaveLength(before.outbox.length + 1);
  });

  it("units that would push on-hand above STOCK_QUANTITY_MAX are refused before any write", async () => {
    const a = await seedItem(STOCK_QUANTITY_MAX - 1);
    await shipped(a, 5);
    const before = await seen(a);

    const result = await runLocked(restocker(), input([line(1, 2)]));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect((result.error as RestockRefusalError).lines).toEqual([
        { lineRef: lineRef(1), reason: "quantity_overflow" },
      ]);
    }
    expect(await seen(a)).toEqual(before);
  });

  it("two rows and no choice ⇒ RESTOCK_LOCATION_REQUIRED with real candidates; nothing is written", async () => {
    const a = await seedItem(10);
    const b = await seedItem(4);
    await shipped(a, 3);
    await shipped(b, 4);
    const before = [await seen(a), await seen(b)];

    const result = await runLocked(restocker(), input([line(1, 2)]));

    expect(result.ok).toBe(false);
    if (!result.ok) {
      const refusal = result.error as RestockRefusalError;
      expect(refusal.refusalCode).toBe("RESTOCK_LOCATION_REQUIRED");
      expect(refusal.lines[0]?.candidates?.map((c) => c.itemId).sort()).toEqual([a, b].sort());
    }
    expect([await seen(a), await seen(b)]).toEqual(before);
  });
});
