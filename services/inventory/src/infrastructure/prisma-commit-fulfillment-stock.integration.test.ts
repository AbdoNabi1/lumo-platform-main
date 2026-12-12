import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import {
  lockOrderForStock,
  PrismaOutboxStore,
  setTenantScope,
  type Database,
  type TransactionClient,
} from "@platform/db";
import {
  createTestPrismaClient,
  runWithRlsEnforced,
  runWithRlsRoleUnscoped,
} from "@platform/db/testing";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import {
  CommitFulfillmentStock,
  type CommitFulfillmentStockInput,
} from "../application/commit-fulfillment-stock.use-case";
import type { TenantUnitOfWork } from "../application/ports/tenant-unit-of-work";
import type { InventoryAdjustmentAppend } from "../domain/stock-adjustment";
import { InventoryItem } from "../domain/inventory-item";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import { Quantity } from "../domain/value-objects/quantity";
import { WarehouseId } from "../domain/value-objects/warehouse-id";
import { InventoryEventTranslator } from "./inventory-event-translator";
import { PrismaInventoryAdjustmentLog } from "./prisma-inventory-adjustment-log";
import { PrismaInventoryItemRepository } from "./prisma-inventory-item-repository";
import { PrismaTenantUnitOfWork } from "./prisma-tenant-unit-of-work";

/**
 * Wave 3b-1b-1 / T1-B — `CommitFulfillmentStock` on REAL PostgreSQL (CI only: the job `Migrations + Prisma repository
 * integration` sets `DATABASE_URL_TEST`; skipped everywhere else, so a skipped run proves nothing).
 *
 * Two kinds of unit of work are used on purpose:
 *  - `PrismaTenantUnitOfWork` over the (superuser) test connection — scopes the tenant first, as production does; used
 *    where RLS is irrelevant (atomicity, constraints, concurrency).
 *  - `EnforcedTenantUnitOfWork` — every transaction runs as the throwaway NOBYPASSRLS probe role with `app.tenant_id`
 *    INITIALLY UNSET (`runWithRlsRoleUnscoped`), so a coordinator that did not scope its own transaction sees nothing.
 *    A pre-scoped `runWithRlsEnforced` transaction would hide that bug and is used only for pure policy assertions.
 * Concurrency is forced with latches and `pg_stat_activity`, never sleeps.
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

/** The tenant unit of work whose transactions start under the enforcing role with NO tenant scope. */
class EnforcedTenantUnitOfWork implements TenantUnitOfWork {
  constructor(
    private readonly prisma: Database,
    private readonly runs: { count: number },
  ) {}

  run<T>(_tenantId: string, work: (tx: unknown) => Promise<T>): Promise<T> {
    this.runs.count += 1;
    return runWithRlsRoleUnscoped(this.prisma, TABLES, (tx) => work(tx), LONG);
  }
}

function unwrap<T>(result: { ok: true; value: T } | { ok: false; error: Error }): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.error.message}`);
  return result.value;
}

describe.runIf(Boolean(databaseUrl))("CommitFulfillmentStock (integration)", () => {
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
  let warehouseId = "";
  let fulfilmentA = "";
  let fulfilmentB = "";
  const variantA = "00000000-0000-4000-8000-000000000011";
  const variantB = "00000000-0000-4000-8000-000000000012";

  function stores() {
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(prisma),
      translator: new InventoryEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "inventory",
    });
    const items = new PrismaInventoryItemRepository({
      prisma,
      outbox,
      context: rootEventContext(ids),
    });
    return { items, adjustments: new PrismaInventoryAdjustmentLog({ prisma }) };
  }

  /** A coordinator over the real stores. `lock` = the production adapter over `lockOrderForStock`. */
  function coordinator(
    options: {
      readonly enforced?: boolean;
      readonly lock?: boolean;
      readonly items?: InventoryItemRepository;
      readonly newHistoryId?: () => string;
      readonly maxAttempts?: number;
    } = {},
  ) {
    const base = stores();
    const runs = { count: 0 };
    const tenantUnitOfWork: TenantUnitOfWork =
      options.enforced === true
        ? new EnforcedTenantUnitOfWork(prisma, runs)
        : {
            run: (tenantId, work) => {
              runs.count += 1;
              return new PrismaTenantUnitOfWork(prisma, LONG).run(tenantId, work);
            },
          };
    const items = options.items ?? base.items;
    const commit = new CommitFulfillmentStock({
      items,
      adjustments: base.adjustments,
      tenantUnitOfWork,
      idGenerator: ids,
      clock,
      newHistoryId: options.newHistoryId ?? (() => crypto.randomUUID()),
      ...(options.lock === false
        ? {}
        : {
            lockOrder: async (tx: unknown, tenantId: string, ref: string) => {
              await lockOrderForStock(tx as TransactionClient, tenantId, ref);
            },
          }),
      ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
    });
    return { commit, runs, items: base.items, adjustments: base.adjustments, tenantUnitOfWork };
  }

  const superuserUow = () => new PrismaTenantUnitOfWork(prisma, LONG);

  function input(
    lines: CommitFulfillmentStockInput["lines"],
    extra: Partial<CommitFulfillmentStockInput> = {},
  ): CommitFulfillmentStockInput {
    return {
      tenantId: tenantA,
      fulfillmentOrderId: fulfilmentA,
      orderRef,
      lines,
      ...extra,
    };
  }

  const line = (lineRef: string, quantity: number, variantId: string | undefined = variantA) => ({
    lineRef,
    productId,
    quantity,
    ...(variantId !== undefined ? { variantId } : {}),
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

  /** A stocked row with one reservation per entry, written through the real repository (events included). */
  async function seedItem(
    onHand: number,
    reservations: readonly { reference: string; quantity: number }[],
    where: { variantId: string | null; productId?: string; tenantId?: string } = {
      variantId: variantA,
    },
  ): Promise<string> {
    const tenantId = where.tenantId ?? tenantA;
    const product = ProductRef.create(where.productId ?? productId);
    const warehouse = WarehouseId.create(warehouseId);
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
    for (const held of reservations) {
      const quantity = Quantity.create(held.quantity);
      if (!quantity.ok) throw new Error("fixture");
      item.reserve(
        UniqueEntityId.from(crypto.randomUUID()),
        quantity.value,
        held.reference,
        crypto.randomUUID(),
        new Date(),
      );
    }
    await superuserUow().run(tenantId, (tx) => stores().items.save(item, tenantId, tx));
    return id;
  }

  /** What a brand-new session sees for one stock row: the row, its reservations, its ledger rows and outbox rows. */
  async function seen(itemId: string, inTenant = tenantA) {
    const [item, reservations, ledger, outbox] = await Promise.all([
      fresh.inventoryItem.findFirst({ where: { id: itemId, tenantId: inTenant } }),
      fresh.reservation.findMany({ where: { itemId, tenantId: inTenant } }),
      fresh.inventoryAdjustment.findMany({
        where: { itemId, tenantId: inTenant, kind: "order_shipment" },
      }),
      fresh.outboxEntry.findMany({ where: { key: itemId } }),
    ]);
    return { item, reservations, ledger, outbox };
  }

  function entryFor(
    itemId: string,
    overrides: Partial<InventoryAdjustmentAppend> = {},
  ): InventoryAdjustmentAppend {
    return {
      id: crypto.randomUUID(),
      tenantId: tenantA,
      itemId,
      productRef: productId,
      variantRef: variantA,
      warehouseId,
      kind: "order_shipment",
      reason: "correction",
      delta: -1,
      onHandAfter: 4,
      reservedAfter: 0,
      actorId: null,
      note: null,
      orderRef,
      fulfillmentOrderId: fulfilmentA,
      ...overrides,
    };
  }

  async function untilBlocked(pid: number): Promise<void> {
    await vi.waitFor(
      async () => {
        const rows = await fresh.$queryRaw<{ n: number | bigint }[]>`
          SELECT count(*) AS n FROM pg_stat_activity
          WHERE pid = ${pid}::int AND wait_event_type = 'Lock'`;
        expect(Number(rows[0]?.n)).toBe(1);
      },
      { timeout: 10_000, interval: 25 },
    );
  }

  beforeAll(() => {
    prisma = createTestPrismaClient(databaseUrl);
    fresh = createTestPrismaClient(databaseUrl);
  });

  beforeEach(async () => {
    expect.hasAssertions();
    tenantA = `tenant-itest-ship-a-${crypto.randomUUID()}`;
    tenantB = `tenant-itest-ship-b-${crypto.randomUUID()}`;
    tenants.push(tenantA, tenantB);
    orderRef = await seedOrder(tenantA);
    productId = crypto.randomUUID();
    warehouseId = `wh-itest-${crypto.randomUUID()}`;
    fulfilmentA = crypto.randomUUID();
    fulfilmentB = crypto.randomUUID();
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

  // ---- atomicity -----------------------------------------------------------------------------------------------

  it("stock, ledger row and outbox event commit together; a fresh session sees all of them", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const before = await seen(itemId);

    const result = unwrap(await coordinator().commit.execute(input([line("a", 3)])));

    expect(result.outcomes[0]).toMatchObject({ reason: "committed", committed: 3, itemId });
    const after = await seen(itemId);
    expect(after.item).toMatchObject({
      onHand: 7,
      reserved: 0,
      version: (before.item?.version ?? 0) + 1,
    });
    expect(after.reservations).toEqual([]);
    expect(after.ledger).toHaveLength(1);
    expect(after.ledger[0]).toMatchObject({
      kind: "order_shipment",
      reason: "correction",
      delta: -3,
      onHandAfter: 7,
      reservedAfter: 0,
      actorId: null,
      orderRef,
      fulfillmentOrderId: fulfilmentA,
      variantRef: variantA,
    });
    expect(after.outbox).toHaveLength(before.outbox.length + 1);
  });

  it("killed after the ledger insert (the stock save fails): item, reservation, ledger and outbox are untouched", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const before = await seen(itemId);
    const real = stores().items;
    const killing = Object.create(real) as InventoryItemRepository;
    killing.save = () => Promise.reject(new Error("killed after the ledger insert"));

    await expect(
      coordinator({ items: killing }).commit.execute(input([line("a", 3)])),
    ).rejects.toThrow("killed after the ledger insert");

    const after = await seen(itemId);
    expect(after.item).toMatchObject({ onHand: 10, reserved: 3, version: before.item?.version });
    expect(after.reservations.map((r) => r.id)).toEqual(before.reservations.map((r) => r.id));
    expect(after.ledger).toEqual([]);
    expect(after.outbox).toHaveLength(before.outbox.length);
  });

  it("a failure on the SECOND group's save rolls back the first group's stock, ledger row and event", async () => {
    const first = await seedItem(10, [{ reference: orderRef, quantity: 2 }], {
      variantId: variantA,
    });
    const second = await seedItem(10, [{ reference: orderRef, quantity: 2 }], {
      variantId: variantB,
    });
    const beforeFirst = await seen(first);
    const beforeSecond = await seen(second);
    const real = stores().items;
    const racing = Object.create(real) as InventoryItemRepository;
    let saves = 0;
    racing.save = async (item, tenantId, tx) => {
      saves += 1;
      if (saves === 2) throw new Error("second group save failed");
      await real.save(item, tenantId, tx);
    };

    await expect(
      coordinator({ items: racing }).commit.execute(
        input([line("a", 2, variantA), line("b", 2, variantB)]),
      ),
    ).rejects.toThrow("second group save failed");

    for (const [id, before] of [
      [first, beforeFirst],
      [second, beforeSecond],
    ] as const) {
      const after = await seen(id);
      expect(after.item).toMatchObject({ onHand: 10, reserved: 2, version: before.item?.version });
      expect(after.ledger).toEqual([]);
      expect(after.outbox).toHaveLength(before.outbox.length);
    }
  });

  it("executeIn inside a caller transaction that then throws leaves nothing behind", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const before = await seen(itemId);
    const { commit } = coordinator();

    await expect(
      superuserUow().run(tenantA, async (tx) => {
        await lockOrderForStock(tx as TransactionClient, tenantA, orderRef);
        const done = await commit.executeIn(input([line("a", 3)]), tx);
        expect(done.ok).toBe(true);
        throw new Error("inbox marker failed");
      }),
    ).rejects.toThrow("inbox marker failed");

    const after = await seen(itemId);
    expect(after.item).toMatchObject({ onHand: 10, reserved: 3, version: before.item?.version });
    expect(after.ledger).toEqual([]);
    expect(after.outbox).toHaveLength(before.outbox.length);
  });

  // ---- the ledger key ------------------------------------------------------------------------------------------

  it("the partial unique index refuses a second order_shipment row for the same (tenant, fulfilment, item) but allows another item and another fulfilment", async () => {
    const itemOne = await seedItem(10, [], { variantId: variantA });
    const itemTwo = await seedItem(10, [], { variantId: variantB });
    const { adjustments } = stores();
    const record = (entry: InventoryAdjustmentAppend) =>
      superuserUow().run(tenantA, (tx) => adjustments.record([entry], tenantA, tx));

    await record(entryFor(itemOne));
    await expect(record(entryFor(itemOne))).rejects.toThrow();
    await record(entryFor(itemTwo)); // another item, same fulfilment
    await record(entryFor(itemOne, { fulfillmentOrderId: fulfilmentB })); // another fulfilment, same item

    const rows = await fresh.inventoryAdjustment.findMany({
      where: { tenantId: tenantA, kind: "order_shipment" },
    });
    expect(rows).toHaveLength(3);
  });

  it("the shipment-key loser's claim returns false and changes nothing; the winner's row is untouched", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const { adjustments } = stores();
    const first = entryFor(itemId, { delta: -3, onHandAfter: 7 });
    const second = entryFor(itemId, { delta: -2, onHandAfter: 8 });

    const won = await superuserUow().run(tenantA, (tx) =>
      adjustments.claimOrderShipment(first, tenantA, tx),
    );
    const lost = await superuserUow().run(tenantA, (tx) =>
      adjustments.claimOrderShipment(second, tenantA, tx),
    );

    expect([won, lost]).toEqual([true, false]);
    const after = await seen(itemId);
    expect(after.ledger.map((r) => [r.id, r.delta])).toEqual([[first.id, -3]]);
    expect(after.item).toMatchObject({ onHand: 10, reserved: 3 });
  });

  it("a concurrent claim of the same key WAITS for the winner, then reports false without a unique violation or an aborted transaction", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const { adjustments } = stores();
    const claimed = deferred();
    const release = deferred();
    const pid = deferred<number>();

    const winner = superuserUow().run(tenantA, async (tx) => {
      const got = await adjustments.claimOrderShipment(entryFor(itemId), tenantA, tx);
      claimed.resolve();
      await release.promise;
      return got;
    });
    await Promise.race([claimed.promise, winner]);

    const loser = superuserUow().run(tenantA, async (tx) => {
      const rows = await (tx as TransactionClient).$queryRaw<{ pid: number }[]>`
        SELECT pg_backend_pid()::int AS pid`;
      pid.resolve(rows[0]?.pid ?? -1);
      const got = await adjustments.claimOrderShipment(entryFor(itemId), tenantA, tx);
      // the transaction must still be usable (no aborted-transaction state after a "conflict")
      const alive = await (tx as TransactionClient).$queryRaw<{ ok: number }[]>`SELECT 1 AS ok`;
      return { got, alive };
    });
    await untilBlocked(await pid.promise);
    release.resolve();

    expect(await winner).toBe(true);
    expect(await loser).toEqual({ got: false, alive: [{ ok: 1 }] });
    expect((await seen(itemId)).ledger).toHaveLength(1);
  });

  it("a reused history-row id belonging to another shipment collides on the PRIMARY KEY and throws — never read as already_committed", async () => {
    const itemOne = await seedItem(10, [{ reference: orderRef, quantity: 2 }], {
      variantId: variantA,
    });
    const itemTwo = await seedItem(10, [{ reference: orderRef, quantity: 2 }], {
      variantId: variantB,
    });
    const sharedId = crypto.randomUUID();
    const { commit } = coordinator({ newHistoryId: () => sharedId });

    const first = unwrap(await commit.execute(input([line("a", 2, variantA)])));
    expect(first.outcomes[0]?.reason).toBe("committed");

    // another fulfilment, another item, the SAME ledger row id
    await expect(
      commit.execute(input([line("a", 2, variantB)], { fulfillmentOrderId: fulfilmentB })),
    ).rejects.toThrow();

    const second = await seen(itemTwo);
    expect(second.ledger).toEqual([]);
    expect(second.item).toMatchObject({ onHand: 10, reserved: 2 });
    expect((await seen(itemOne)).ledger).toHaveLength(1);
  });

  // ---- grouping, shortfall, replay -----------------------------------------------------------------------------

  it("lines 2 + 3 on one row with reservation 5 write ONE −5 ledger row", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 5 }]);

    const result = unwrap(await coordinator().commit.execute(input([line("a", 2), line("b", 3)])));

    expect(result.rows).toHaveLength(1);
    const after = await seen(itemId);
    expect(after.ledger.map((r) => r.delta)).toEqual([-5]);
    expect(after.item).toMatchObject({ onHand: 5, reserved: 0 });
    expect(result.outcomes.map((o) => [o.committed, o.uncommitted, o.reason])).toEqual([
      [2, 0, "committed"],
      [3, 0, "committed"],
    ]);
  });

  it("reservation 4 against lines 2 + 3 writes ONE −4 row and reports a shortfall of 1", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 4 }]);

    const result = unwrap(await coordinator().commit.execute(input([line("a", 2), line("b", 3)])));

    expect((await seen(itemId)).ledger.map((r) => r.delta)).toEqual([-4]);
    expect(result.outcomes.map((o) => [o.committed, o.uncommitted, o.reason])).toEqual([
      [2, 0, "committed"],
      [2, 1, "shortfall"],
    ]);
  });

  it("replay after the reservation was consumed: already_committed, zero writes", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const { commit } = coordinator();
    unwrap(await commit.execute(input([line("a", 3)])));
    const before = await seen(itemId);

    const replay = unwrap(await commit.execute(input([line("a", 3)])));

    expect(replay.outcomes[0]).toMatchObject({ reason: "already_committed", committed: 0 });
    expect(replay.rows).toEqual([]);
    const after = await seen(itemId);
    expect(after.item).toMatchObject({ onHand: 7, reserved: 0, version: before.item?.version });
    expect(after.ledger).toHaveLength(1);
    expect(after.outbox).toHaveLength(before.outbox.length);
  });

  it("repeated lines of one order item (line:<index>:<ref> refs) resolve to one stock row and one ledger row", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 5 }]);
    const ref = crypto.randomUUID();

    const result = unwrap(
      await coordinator().commit.execute(
        input([line(`line:0:${ref}`, 2), line(`line:1:${ref}`, 3)]),
      ),
    );

    expect((await seen(itemId)).ledger).toHaveLength(1);
    expect(result.outcomes.map((o) => [o.lineRef, o.committed])).toEqual([
      [`line:0:${ref}`, 2],
      [`line:1:${ref}`, 3],
    ]);
  });

  it("another tenant's identical order/fulfilment ids never collide: each tenant has its own stock, key and ledger", async () => {
    const mine = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const theirs = await seedItem(10, [{ reference: orderRef, quantity: 3 }], {
      variantId: variantA,
      tenantId: tenantB,
    });

    unwrap(await coordinator().commit.execute(input([line("a", 3)])));
    const sameIds = unwrap(
      await coordinator().commit.execute(input([line("a", 3)], { tenantId: tenantB })),
    );

    expect(sameIds.outcomes[0]?.reason).toBe("committed");
    expect((await seen(mine)).ledger).toHaveLength(1);
    expect((await seen(theirs, tenantB)).ledger).toHaveLength(1);
    expect((await seen(theirs, tenantB)).item).toMatchObject({ onHand: 7, reserved: 0 });
  });

  // ---- concurrency ---------------------------------------------------------------------------------------------

  it("two concurrent execute calls for the SAME fulfilment (order lock): exactly one ledger row and one decrement", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);

    const [one, two] = await Promise.all([
      coordinator().commit.execute(input([line("a", 3)])),
      coordinator().commit.execute(input([line("a", 3)])),
    ]);

    const reasons = [unwrap(one).outcomes[0]?.reason, unwrap(two).outcomes[0]?.reason].sort();
    expect(reasons).toEqual(["already_committed", "committed"]);
    const after = await seen(itemId);
    expect(after.ledger).toHaveLength(1);
    expect(after.item).toMatchObject({ onHand: 7, reserved: 0 });
  });

  it("two concurrent executeIn calls for the SAME fulfilment WITHOUT the order lock: the claim index alone keeps the ledger exactly-once", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const { commit } = coordinator({ lock: false });
    const run = () =>
      superuserUow().run(tenantA, (tx) => commit.executeIn(input([line("a", 3)]), tx));

    const [one, two] = await Promise.all([run(), run()]);

    const reasons = [unwrap(one).outcomes[0]?.reason, unwrap(two).outcomes[0]?.reason].sort();
    expect(reasons).toEqual(["already_committed", "committed"]);
    const after = await seen(itemId);
    expect(after.ledger).toHaveLength(1);
    expect(after.item).toMatchObject({ onHand: 7, reserved: 0 });
  });

  it("executeIn WITH and WITHOUT the order lock in successive callers keeps the ledger exactly-once", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 5 }]);
    const { commit } = coordinator({ lock: false });

    const withLock = await superuserUow().run(tenantA, async (tx) => {
      await lockOrderForStock(tx as TransactionClient, tenantA, orderRef);
      return commit.executeIn(input([line("a", 3)]), tx);
    });
    const withoutLock = await superuserUow().run(tenantA, (tx) =>
      commit.executeIn(input([line("a", 3)]), tx),
    );

    expect(unwrap(withLock).outcomes[0]?.reason).toBe("committed");
    expect(unwrap(withoutLock).outcomes[0]?.reason).toBe("already_committed");
    const after = await seen(itemId);
    expect(after.ledger).toHaveLength(1);
    expect(after.item).toMatchObject({ onHand: 7, reserved: 2 });
  });

  it("two fulfilments sharing a row concurrently (3 + 3 on reservation 5, no order lock): decrement bounded by 5, one whole-attempt retry observed, nothing thrown", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 5 }]);
    // both attempts READ the row before either writes, so the later writer loses the version CAS
    const real = stores().items;
    const bothRead = deferred();
    let reads = 0;
    const latched = Object.create(real) as InventoryItemRepository;
    latched.findByProduct = async (product, tenantId, tx) => {
      const rows = await real.findByProduct(product, tenantId, tx);
      reads += 1;
      if (reads === 2) bothRead.resolve();
      if (reads <= 2) await bothRead.promise;
      return rows;
    };
    const unlocked = coordinator({ lock: false, items: latched });

    const [one, two] = await Promise.all([
      unlocked.commit.execute(input([line("a", 3)])),
      unlocked.commit.execute(input([line("a", 3)], { fulfillmentOrderId: fulfilmentB })),
    ]);

    const outcomes = [unwrap(one).outcomes[0], unwrap(two).outcomes[0]];
    expect(outcomes.map((o) => o?.committed).sort()).toEqual([2, 3]);
    expect(outcomes.map((o) => o?.reason).sort()).toEqual(["committed", "shortfall"]);
    expect(unlocked.runs.count).toBe(3); // 2 first attempts + 1 retry after the CAS conflict
    const after = await seen(itemId);
    expect(after.item).toMatchObject({ onHand: 5, reserved: 0 });
    expect(after.ledger.map((r) => r.delta).sort((a, b) => a - b)).toEqual([-3, -2]);
    expect(new Set(after.ledger.map((r) => r.fulfillmentOrderId))).toEqual(
      new Set([fulfilmentA, fulfilmentB]),
    );
  });

  it("two fulfilments sharing a row concurrently WITH the order lock are serialised: same totals, no retry", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 5 }]);
    const locked = coordinator();

    const [one, two] = await Promise.all([
      locked.commit.execute(input([line("a", 3)])),
      locked.commit.execute(input([line("a", 3)], { fulfillmentOrderId: fulfilmentB })),
    ]);

    expect([unwrap(one).outcomes[0]?.committed, unwrap(two).outcomes[0]?.committed].sort()).toEqual(
      [2, 3],
    );
    expect(locked.runs.count).toBe(2);
    expect((await seen(itemId)).item).toMatchObject({ onHand: 5, reserved: 0 });
  });

  it("the whole attempt is retried after a real lock timeout and succeeds on a fresh transaction", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const release = deferred();
    const holding = deferred();
    // another transaction holds the order lock; the coordinator's first attempt times out on it (short injected timeout)
    const holder = superuserUow().run(tenantA, async (tx) => {
      await lockOrderForStock(tx as TransactionClient, tenantA, orderRef);
      holding.resolve();
      await release.promise;
    });
    await Promise.race([holding.promise, holder]);
    let attempts = 0;
    const base = stores();
    const retrying = new CommitFulfillmentStock({
      items: base.items,
      adjustments: base.adjustments,
      tenantUnitOfWork: superuserUow(),
      idGenerator: ids,
      clock,
      newHistoryId: () => crypto.randomUUID(),
      lockOrder: async (tx, tenantId, ref) => {
        attempts += 1;
        if (attempts === 2) release.resolve(); // free the lock before the retry's attempt
        // attempt 1 gives up after 300 ms; the retry (holder released above) waits generously
        await lockOrderForStock(tx as TransactionClient, tenantId, ref, {
          lockTimeoutMs: attempts === 1 ? 300 : 10_000,
        });
      },
    });

    const result = unwrap(await retrying.execute(input([line("a", 3)])));
    await holder;

    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(result.outcomes[0]?.reason).toBe("committed");
    expect((await seen(itemId)).ledger).toHaveLength(1);
  });

  it("a CAS conflict on every attempt exhausts the retries and throws ConcurrencyError, leaving nothing behind", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const real = stores().items;
    const conflicting = Object.create(real) as InventoryItemRepository;
    conflicting.save = () => Promise.reject(new ConcurrencyError("modified concurrently"));
    const unlocked = coordinator({ items: conflicting, maxAttempts: 2 });

    await expect(unlocked.commit.execute(input([line("a", 3)]))).rejects.toBeInstanceOf(
      ConcurrencyError,
    );

    expect(unlocked.runs.count).toBe(2);
    const after = await seen(itemId);
    expect(after.ledger).toEqual([]);
    expect(after.item).toMatchObject({ onHand: 10, reserved: 3 });
  });

  // ---- constraints ---------------------------------------------------------------------------------------------

  it("CHECK inventory_adjustments_order_shipment_check refuses a null order_ref, a null fulfillment_order_id and delta >= 0", async () => {
    const itemId = await seedItem(10, []);
    const insert = (overrides: {
      orderRef?: string | null;
      fulfillmentOrderId?: string | null;
      delta?: number;
    }) => {
      const row = {
        orderRef: "orderRef" in overrides ? overrides.orderRef : orderRef,
        fulfillmentOrderId:
          "fulfillmentOrderId" in overrides ? overrides.fulfillmentOrderId : fulfilmentA,
        delta: overrides.delta ?? -1,
      };
      return prisma.$executeRaw`
        INSERT INTO "inventory"."inventory_adjustments"
          ("id", "tenant_id", "item_id", "product_ref", "variant_ref", "warehouse_id", "kind", "reason", "delta",
           "on_hand_after", "reserved_after", "actor_id", "note", "order_ref", "fulfillment_order_id")
        VALUES (${crypto.randomUUID()}::uuid, ${tenantA}, ${itemId}::uuid, ${productId}, NULL, ${warehouseId},
                'order_shipment', 'correction', ${row.delta}::integer, 5, 0, NULL, NULL, ${row.orderRef},
                ${row.fulfillmentOrderId}::uuid)`;
    };

    const refusal = /23514|order_shipment_check/;
    await expect(insert({ orderRef: null })).rejects.toThrow(refusal);
    await expect(insert({ fulfillmentOrderId: null })).rejects.toThrow(refusal);
    await expect(insert({ delta: 1 })).rejects.toThrow(refusal);
    await expect(insert({ delta: 0 })).rejects.toThrow();
    // control: the same row, valid, is accepted
    await expect(insert({})).resolves.toBe(1);
  });

  it("the widened kind CHECK still refuses an unknown kind", async () => {
    const itemId = await seedItem(10, []);
    await expect(
      prisma.$executeRaw`
        INSERT INTO "inventory"."inventory_adjustments"
          ("id", "tenant_id", "item_id", "product_ref", "warehouse_id", "kind", "reason", "delta",
           "on_hand_after", "reserved_after")
        VALUES (${crypto.randomUUID()}::uuid, ${tenantA}, ${itemId}::uuid, ${productId}, ${warehouseId},
                'bogus', 'correction', -1, 5, 0)`,
    ).rejects.toThrow(/23514|kind_check/);
  });

  // ---- row-level security --------------------------------------------------------------------------------------

  it("RLS: another tenant can neither read nor insert (WITH CHECK) an order_shipment row", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const { adjustments } = stores();
    expect(
      await runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
        adjustments.claimOrderShipment(entryFor(itemId), tenantA, tx),
      ),
    ).toBe(true);

    const seenByB = await runWithRlsEnforced(prisma, tenantB, TABLES, (tx) =>
      tx.inventoryAdjustment.findMany({ where: { tenantId: tenantA, kind: "order_shipment" } }),
    );
    expect(seenByB).toEqual([]);

    await expect(
      runWithRlsEnforced(prisma, tenantB, TABLES, (tx) =>
        // the adapter's own tenant assertion is satisfied on purpose: the DATABASE must refuse it
        adjustments.claimOrderShipment(
          entryFor(itemId, { fulfillmentOrderId: fulfilmentB }),
          tenantA,
          tx,
        ),
      ),
    ).rejects.toThrow();
    expect(
      await fresh.inventoryAdjustment.count({
        where: { tenantId: tenantA, kind: "order_shipment", fulfillmentOrderId: fulfilmentB },
      }),
    ).toBe(0);
  });

  it("RLS: under the enforcing role with the tenant scope INITIALLY UNSET, execute scopes its own transaction (via the order lock) and commits", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const enforced = coordinator({ enforced: true });

    const result = unwrap(await enforced.commit.execute(input([line("a", 3)])));

    expect(result.outcomes[0]).toMatchObject({ reason: "committed", committed: 3 });
    expect(enforced.runs.count).toBe(1);
    const after = await seen(itemId);
    expect(after.item).toMatchObject({ onHand: 7, reserved: 0 });
    expect(after.ledger).toHaveLength(1);
  });

  it("RLS control: the same unscoped enforcing transaction WITHOUT any scoping sees no stock at all (not_reserved) and writes nothing", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const enforced = coordinator({ enforced: true, lock: false });

    const result = unwrap(await enforced.commit.execute(input([line("a", 3)])));

    expect(result.outcomes[0]?.reason).toBe("not_reserved");
    const after = await seen(itemId);
    expect(after.item).toMatchObject({ onHand: 10, reserved: 3 });
    expect(after.ledger).toEqual([]);
  });

  it("RLS: a caller that scopes its own enforcing transaction and calls executeIn (the consumer shape) commits; tenant B's identical request does not touch tenant A", async () => {
    const itemId = await seedItem(10, [{ reference: orderRef, quantity: 3 }]);
    const { commit } = coordinator({ lock: false });

    const committed = await runWithRlsRoleUnscoped(
      prisma,
      TABLES,
      async (tx) => {
        await setTenantScope(tx, tenantA);
        return commit.executeIn(input([line("a", 3)]), tx);
      },
      LONG,
    );
    const asOther = await runWithRlsRoleUnscoped(
      prisma,
      TABLES,
      async (tx) => {
        await setTenantScope(tx, tenantB);
        return commit.executeIn(input([line("a", 3)], { tenantId: tenantB }), tx);
      },
      LONG,
    );

    expect(unwrap(committed).outcomes[0]?.reason).toBe("committed");
    expect(unwrap(asOther).outcomes[0]?.reason).toBe("not_reserved");
    const after = await seen(itemId);
    expect(after.item).toMatchObject({ onHand: 7, reserved: 0 });
    expect(after.ledger).toHaveLength(1);
  });
});
