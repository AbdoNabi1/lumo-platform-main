import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, type Database } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { HoldOrderUnits } from "../application/hold-order-units.use-case";
import { InventoryItem } from "../domain/inventory-item";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import { Quantity } from "../domain/value-objects/quantity";
import { WarehouseId } from "../domain/value-objects/warehouse-id";
import { InventoryEventTranslator } from "./inventory-event-translator";
import { PrismaInventoryItemRepository } from "./prisma-inventory-item-repository";
import { PrismaTenantUnitOfWork } from "./prisma-tenant-unit-of-work";

/** `HoldOrderUnits` on real PostgreSQL; skipped without `DATABASE_URL_TEST`. */
const databaseUrl = process.env["DATABASE_URL_TEST"];

describe.runIf(Boolean(databaseUrl))("HoldOrderUnits (integration)", () => {
  const clock: Clock = { now: () => new Date() };
  const ids: IdGenerator = { generate: () => crypto.randomUUID() };
  const variantId = "00000000-0000-4000-8000-000000000011";
  const location = "location-1";
  const tenants: string[] = [];
  let prisma: Database;
  let tenant: string;
  let productId: string;

  beforeAll(() => {
    prisma = createTestPrismaClient(databaseUrl);
  });
  beforeEach(() => {
    expect.hasAssertions();
    tenant = `hold-units-${crypto.randomUUID()}`;
    productId = crypto.randomUUID();
    tenants.push(tenant);
  });
  afterAll(async () => {
    const where = { tenantId: { in: tenants } };
    await prisma.reservation.deleteMany({ where });
    await prisma.inventoryItem.deleteMany({ where });
    await prisma.$disconnect();
  });

  const repository = () =>
    new PrismaInventoryItemRepository({
      prisma,
      outbox: new OutboxWriter({
        store: new PrismaOutboxStore(prisma),
        translator: new InventoryEventTranslator(),
        serializer: new InMemoryEventSerializer(),
        clock,
        producer: "inventory",
      }),
      context: rootEventContext(ids),
    });
  const run = <T>(work: (tx: unknown) => Promise<T>) =>
    new PrismaTenantUnitOfWork(prisma, { timeoutMs: 30_000, maxWaitMs: 10_000 }).run(tenant, work);

  async function seed(onHand: number): Promise<string> {
    const product = ProductRef.create(productId);
    const warehouse = WarehouseId.create(location);
    const stock = Quantity.create(onHand);
    if (!product.ok || !warehouse.ok || !stock.ok) throw new Error("fixture");
    const id = crypto.randomUUID();
    const item = InventoryItem.create(
      UniqueEntityId.from(id),
      product.value,
      warehouse.value,
      variantId,
    );
    item.receive(stock.value, crypto.randomUUID(), clock.now());
    await run((tx) => repository().save(item, tenant, tx));
    return id;
  }

  const hold = (orderRef: string, quantity: number, items = repository()) =>
    run((tx) =>
      new HoldOrderUnits({ items, idGenerator: ids, clock }).executeIn(
        {
          tenantId: tenant,
          orderRef,
          locationIds: [location],
          units: [{ productId, variantId, quantity, policy: "deny" }],
        },
        tx,
      ),
    );

  const stored = async (rowId: string) => {
    const row = await prisma.inventoryItem.findFirstOrThrow({
      where: { id: rowId, tenantId: tenant },
      include: { reservations: true },
    });
    return { onHand: row.onHand, reserved: row.reserved, reservations: row.reservations };
  };

  it("raising keeps one reservation per row and order, under its id", async () => {
    const row = await seed(5);
    const order = crypto.randomUUID();
    await hold(order, 1);
    const [first] = (await stored(row)).reservations;
    await hold(order, 3);
    const after = await stored(row);
    expect(after.reserved).toBe(4);
    expect(after.reservations).toHaveLength(1);
    expect(after.reservations[0]).toMatchObject({ id: first?.id, quantity: 4, reference: order });
  });

  it("two orders for the last unit, both having read it: one holds it, one must retry", async () => {
    const row = await seed(1);
    let waiting = 0;
    let open: () => void = () => undefined;
    const bothRead = new Promise<void>((resolve) => (open = resolve));
    const barrier = (): InventoryItemRepository => {
      const items = repository();
      const read = items.findByProduct.bind(items);
      items.findByProduct = async (...args) => {
        const rows = await read(...args);
        if ((waiting += 1) === 2) open();
        await bothRead;
        return rows;
      };
      return items;
    };
    const results = await Promise.allSettled([
      hold(crypto.randomUUID(), 1, barrier() as PrismaInventoryItemRepository),
      hold(crypto.randomUUID(), 1, barrier() as PrismaInventoryItemRepository),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(ConcurrencyError);
    const after = await stored(row);
    expect([after.onHand, after.reserved, after.reservations.length]).toEqual([1, 1, 1]);
  });

  it("the order that comes after is told what is left", async () => {
    const row = await seed(1);
    await hold(crypto.randomUUID(), 1);
    const late = await hold(crypto.randomUUID(), 1);
    expect(late).toMatchObject({
      ok: false,
      error: { shortages: [{ productId, variantId, requested: 1, available: 0 }] },
    });
    const after = await stored(row);
    expect([after.reserved, after.reservations.length]).toEqual([1, 1]);
  });
});
