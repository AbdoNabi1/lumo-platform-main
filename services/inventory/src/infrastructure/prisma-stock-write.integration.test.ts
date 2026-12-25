import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, PrismaUnitOfWork, type Database } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import { AdjustInventory } from "../application/adjust-inventory.use-case";
import { ReceiveStock } from "../application/receive-stock.use-case";
import { ReserveStock } from "../application/reserve-stock.use-case";
import { TransferStock } from "../application/transfer-stock.use-case";
import type { InventoryAdjustmentLog } from "../domain/inventory-adjustment-log";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InventoryItem } from "../domain/inventory-item";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import { Quantity } from "../domain/value-objects/quantity";
import { WarehouseId } from "../domain/value-objects/warehouse-id";
import { InventoryEventTranslator } from "./inventory-event-translator";
import { PrismaInventoryAdjustmentLog } from "./prisma-inventory-adjustment-log";
import { PrismaInventoryItemRepository } from "./prisma-inventory-item-repository";
import { PrismaTenantUnitOfWork } from "./prisma-tenant-unit-of-work";

/**
 * Wave 3a-2 / T2-C — the staff stock writes on REAL PostgreSQL (CI only: the job
 * `Migrations + Prisma repository integration` sets `DATABASE_URL_TEST`; skipped everywhere else).
 *
 * Atomicity does not depend on RLS, so the rollback tests run the real `PrismaTenantUnitOfWork` over the superuser
 * connection on purpose. The isolation test runs inside `runWithRlsEnforced` (NOBYPASSRLS role) and asserts, inside
 * that transaction, that the role is neither a superuser nor BYPASSRLS.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

describe.runIf(Boolean(databaseUrl))("staff stock writes (integration)", () => {
  const clock: Clock = { now: () => new Date() };
  const ids: IdGenerator = { generate: () => crypto.randomUUID() };
  let prisma: Database;
  let fresh: Database;
  const tenants: string[] = [];
  let tenantId = "";

  function wire() {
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
    const adjustments = new PrismaInventoryAdjustmentLog({ prisma });
    const deps = {
      items,
      adjustments,
      tenantUnitOfWork: new PrismaTenantUnitOfWork(prisma),
      idGenerator: ids,
      clock,
      newHistoryId: () => crypto.randomUUID(),
    };
    return {
      items,
      adjustments,
      deps,
      receive: new ReceiveStock(deps),
      adjust: new AdjustInventory(deps),
      transfer: new TransferStock(deps),
      reserve: new ReserveStock({
        items,
        unitOfWork: new PrismaUnitOfWork(prisma),
        idGenerator: ids,
        clock,
      }),
    };
  }

  const target = () => ({
    tenantId,
    productId: crypto.randomUUID(),
    variantId: crypto.randomUUID(),
    warehouseId: `wh-itest-${crypto.randomUUID()}`,
  });

  /** What a brand-new session sees for one item: the row, its reservations, its history and its outbox rows. */
  async function seen(itemId: string, inTenant = tenantId) {
    const [item, reservations, history, outbox] = await Promise.all([
      fresh.inventoryItem.findFirst({ where: { id: itemId, tenantId: inTenant } }),
      fresh.reservation.findMany({ where: { itemId, tenantId: inTenant } }),
      fresh.inventoryAdjustment.findMany({ where: { itemId, tenantId: inTenant } }),
      fresh.outboxEntry.findMany({ where: { key: itemId } }),
    ]);
    return { item, reservations, history, outbox };
  }

  beforeAll(() => {
    prisma = createTestPrismaClient(databaseUrl);
    fresh = createTestPrismaClient(databaseUrl);
  });

  beforeEach(() => {
    expect.hasAssertions();
    tenantId = `tenant-itest-stock-${crypto.randomUUID()}`;
    tenants.push(tenantId);
  });

  afterAll(async () => {
    for (const tenant of tenants) {
      await prisma.inventoryAdjustment.deleteMany({ where: { tenantId: tenant } });
      await prisma.reservation.deleteMany({ where: { tenantId: tenant } });
      await prisma.inventoryItem.deleteMany({ where: { tenantId: tenant } });
      await prisma.outboxEntry.deleteMany({ where: { tenantId: tenant } });
    }
    await prisma.$disconnect();
    await fresh.$disconnect();
  });

  it("receive: item, reservation set, history and outbox commit together; a fresh session sees all four", async () => {
    const app = wire();
    const where = target();
    const received = await app.receive.execute({ ...where, quantity: 10, actorId: "staff-itest" });
    expect(received.ok).toBe(true);
    const reserved = await app.reserve.execute({ ...where, quantity: 3, reference: "order-itest" });
    expect(reserved.ok).toBe(true);
    const adjusted = await app.adjust.execute({
      ...where,
      mode: "available",
      available: 5,
      actorId: "staff-itest",
      reason: "count",
      note: "recount",
    });
    expect(adjusted.ok && adjusted.value).toMatchObject({ onHand: 8, reserved: 3, available: 5 });

    const itemId = adjusted.ok ? (adjusted.value.itemId ?? "") : "";
    const view = await seen(itemId);
    expect(view.item).toMatchObject({ onHand: 8, reserved: 3 });
    expect(view.reservations).toHaveLength(1);
    expect(
      view.history.map((row) => [
        row.kind,
        row.delta,
        row.onHandAfter,
        row.reservedAfter,
        row.reason,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["receive", 10, 10, 0, "received"],
        ["adjust", -2, 8, 3, "count"],
      ]),
    );
    expect(view.history).toHaveLength(2);
    expect(view.history.every((row) => row.actorId === "staff-itest")).toBe(true);
    // receive + reserve + adjust each raised one InventoryAdjusted event
    expect(view.outbox).toHaveLength(3);
  });

  it("a history insert failure rolls back the item row, the reservation rows and the outbox rows", async () => {
    const app = wire();
    const where = target();
    const received = await app.receive.execute({ ...where, quantity: 10 });
    expect(received.ok).toBe(true);
    expect(
      (await app.reserve.execute({ ...where, quantity: 3, reference: "order-itest" })).ok,
    ).toBe(true);
    const itemId = received.ok ? received.value.itemId : "";
    const before = await seen(itemId);

    // a REAL database refusal: the CHECK on `kind` rejects the row, aborting the transaction
    const corrupting: InventoryAdjustmentLog = {
      record: (entries, tenant, tx) =>
        app.adjustments.record(
          entries.map((entry) => ({ ...entry, kind: "bogus" as never })),
          tenant,
          tx,
        ),
      list: (query, tenant, tx) => app.adjustments.list(query, tenant, tx),
      claimOrderShipment: (entry, tenant, tx) =>
        app.adjustments.claimOrderShipment(entry, tenant, tx),
      findOrderShipments: (fulfillmentOrderId, tenant, tx) =>
        app.adjustments.findOrderShipments(fulfillmentOrderId, tenant, tx),
      claimOrderReturn: (entry, tenant, tx) => app.adjustments.claimOrderReturn(entry, tenant, tx),
      claimOrderRefund: (entry, tenant, tx) => app.adjustments.claimOrderRefund(entry, tenant, tx),
      findOrderLedger: (tenant, orderRefs, tx) =>
        app.adjustments.findOrderLedger(tenant, orderRefs, tx),
    };
    const adjust = new AdjustInventory({ ...app.deps, adjustments: corrupting });
    await expect(
      adjust.execute({ ...where, mode: "onHand", onHand: 5, actorId: "staff-itest" }),
    ).rejects.toThrow();

    const after = await seen(itemId);
    expect(after.item).toMatchObject({ onHand: 10, reserved: 3, version: before.item?.version });
    expect(after.reservations.map((row) => row.id).sort()).toEqual(
      before.reservations.map((row) => row.id).sort(),
    );
    expect(after.outbox).toHaveLength(before.outbox.length);
    expect(after.history).toHaveLength(0);
  });

  it("a transfer whose second leg fails leaves both items, history and outbox unchanged", async () => {
    const app = wire();
    const where = target();
    const destination = `wh-itest-${crypto.randomUUID()}`;
    const received = await app.receive.execute({ ...where, quantity: 10, actorId: "staff-itest" });
    const sourceId = received.ok ? received.value.itemId : "";
    const before = await seen(sourceId);

    let saves = 0;
    const failingItems = new Proxy(app.items, {
      get(real, property, receiver) {
        if (property !== "save") return Reflect.get(real, property, receiver) as unknown;
        return async (item: InventoryItem, tenant: string, tx?: unknown) => {
          saves += 1;
          if (saves === 2) throw new Error("destination leg failed");
          await real.save(item, tenant, tx);
        };
      },
    }) as InventoryItemRepository;
    const transfer = new TransferStock({ ...app.deps, items: failingItems });

    await expect(
      transfer.execute({
        tenantId,
        productId: where.productId,
        variantId: where.variantId,
        sourceWarehouseId: where.warehouseId,
        destinationWarehouseId: destination,
        quantity: 4,
        actorId: "staff-itest",
      }),
    ).rejects.toThrow("destination leg failed");

    const after = await seen(sourceId);
    expect(after.item).toMatchObject({ onHand: 10, version: before.item?.version });
    expect(after.history).toHaveLength(before.history.length);
    expect(after.outbox).toHaveLength(before.outbox.length);
    expect(
      await fresh.inventoryItem.count({
        where: { tenantId, productRef: where.productId, warehouseId: destination },
      }),
    ).toBe(0);
    expect(await fresh.inventoryAdjustment.count({ where: { tenantId } })).toBe(
      before.history.length,
    );
  });

  it("set_config is applied before work (current_setting('app.tenant_id') inside work equals the tenant)", async () => {
    const uow = new PrismaTenantUnitOfWork(prisma);
    const inside = await uow.run(tenantId, async (tx) => {
      const client = tx as Pick<Database, "$queryRaw">;
      const rows = await client.$queryRaw<
        { tenant: string }[]
      >`SELECT current_setting('app.tenant_id', true) AS tenant`;
      return rows[0]?.tenant;
    });
    expect(inside).toBe(tenantId);
  });

  it("InventoryAdjusted payload is byte-identical with and without a business reason", async () => {
    const run = async (extra: { reason?: "damaged"; note?: string }) => {
      const app = wire();
      const where = {
        ...target(),
        productId: "product-itest-payload",
        variantId: "variant-itest-payload",
        warehouseId: "wh-itest-payload",
      };
      const owner = `${tenantId}-${extra.reason ?? "plain"}`;
      tenants.push(owner);
      await app.receive.execute({ ...where, tenantId: owner, quantity: 10 });
      const adjusted = await app.adjust.execute({
        ...where,
        tenantId: owner,
        mode: "onHand",
        onHand: 6,
        actorId: "staff-itest",
        ...extra,
      });
      const itemId = adjusted.ok ? (adjusted.value.itemId ?? "") : "";
      const rows = await fresh.outboxEntry.findMany({
        where: { key: itemId },
        orderBy: { createdAt: "asc" },
      });
      return rows
        .map(
          (row) =>
            (JSON.parse(Buffer.from(row.payload).toString("utf-8")) as { payload: unknown })
              .payload,
        )
        .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
    };
    const plain = await run({});
    const withReason = await run({ reason: "damaged", note: "box fell" });
    expect(plain).toHaveLength(2);
    expect(withReason).toEqual(plain);
    expect(JSON.stringify(plain)).toContain('"reason":"adjusted"');
    expect(JSON.stringify(withReason)).not.toContain("damaged");
  });

  it("enforced role: item + history + outbox writes for tenant A succeed and a write naming B is refused", async () => {
    const tenantB = `${tenantId}-other`;
    tenants.push(tenantB);
    const tables = [
      { schema: "inventory", table: "inventory_adjustments" },
      { schema: "inventory", table: "inventory_items" },
      { schema: "inventory", table: "reservations" },
      { schema: "platform", table: "outbox" },
    ] as const;
    const app = wire();
    const where = target();
    const itemId = crypto.randomUUID();
    const product = ProductRef.create(where.productId);
    const warehouse = WarehouseId.create(where.warehouseId);
    const quantity = Quantity.create(5);
    if (!product.ok || !warehouse.ok || !quantity.ok) throw new Error("test setup: invalid VO");
    const newItem = () => {
      const item = InventoryItem.create(
        UniqueEntityId.from(crypto.randomUUID()),
        product.value,
        warehouse.value,
        where.variantId,
      );
      item.receive(quantity.value, crypto.randomUUID(), new Date());
      return item;
    };
    const aItem = InventoryItem.create(
      UniqueEntityId.from(itemId),
      product.value,
      warehouse.value,
      where.variantId,
    );
    aItem.receive(quantity.value, crypto.randomUUID(), new Date());

    const role = await runWithRlsEnforced(prisma, tenantId, tables, async (tx) => {
      const rows = await tx.$queryRaw<
        { rolbypassrls: boolean; rolsuper: boolean }[]
      >`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`;
      await app.items.save(aItem, tenantId, tx);
      await app.adjustments.record(
        [
          {
            id: crypto.randomUUID(),
            tenantId,
            itemId,
            productRef: where.productId,
            variantRef: where.variantId,
            warehouseId: where.warehouseId,
            kind: "receive",
            reason: "received",
            delta: 5,
            onHandAfter: 5,
            reservedAfter: 0,
            actorId: "staff-itest",
            note: null,
          },
        ],
        tenantId,
        tx,
      );
      return rows;
    });
    // the writes above ran as a role that is neither a superuser nor BYPASSRLS
    expect(role).toEqual([{ rolbypassrls: false, rolsuper: false }]);
    const view = await seen(itemId);
    expect(view.item).toMatchObject({ onHand: 5, tenantId });
    expect(view.history).toHaveLength(1);
    expect(view.outbox).toHaveLength(1);

    // the DATABASE (not the adapters' own assertions) refuses rows naming another tenant under this scope
    await expect(
      runWithRlsEnforced(prisma, tenantId, tables, (tx) => app.items.save(newItem(), tenantB, tx)),
    ).rejects.toThrow();
    await expect(
      runWithRlsEnforced(prisma, tenantId, tables, (tx) =>
        tx.inventoryAdjustment.create({
          data: {
            id: crypto.randomUUID(),
            tenantId: tenantB,
            itemId: crypto.randomUUID(),
            productRef: where.productId,
            variantRef: where.variantId,
            warehouseId: where.warehouseId,
            kind: "receive",
            reason: "received",
            delta: 1,
            onHandAfter: 1,
            reservedAfter: 0,
          },
        }),
      ),
    ).rejects.toThrow();
    expect(await fresh.inventoryItem.count({ where: { tenantId: tenantB } })).toBe(0);
    expect(await fresh.inventoryAdjustment.count({ where: { tenantId: tenantB } })).toBe(0);
  });

  it("ConcurrencyError from a stale version rolls back history too", async () => {
    const app = wire();
    const where = target();
    const received = await app.receive.execute({ ...where, quantity: 10 });
    const itemId = received.ok ? received.value.itemId : "";

    const racing = new Proxy(app.items, {
      get(real, property, receiver) {
        if (property !== "save") return Reflect.get(real, property, receiver) as unknown;
        return async (item: InventoryItem, tenant: string, tx?: unknown) => {
          // another writer commits first, so this transaction's version check matches no row
          await fresh.inventoryItem.updateMany({
            where: { id: itemId, tenantId: tenant },
            data: { version: { increment: 1 } },
          });
          await real.save(item, tenant, tx);
        };
      },
    }) as InventoryItemRepository;
    const adjust = new AdjustInventory({ ...app.deps, items: racing });

    await expect(
      adjust.execute({ ...where, mode: "onHand", onHand: 4, actorId: "staff-itest" }),
    ).rejects.toBeInstanceOf(ConcurrencyError);

    const after = await seen(itemId);
    expect(after.item?.onHand).toBe(10);
    expect(after.history).toHaveLength(0);
  });
});
