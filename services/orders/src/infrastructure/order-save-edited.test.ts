import { randomUUID } from "node:crypto";
import { PrismaOutboxStore, PrismaUnitOfWork, type Database } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Order } from "../domain/order";
import { editedLines, editedTotals, type OrderEditChanges } from "../domain/order-edit";
import type { OrderRepository } from "../domain/order-repository";
import { editableOrder, orderEditLine, snapshotOf } from "../testing/order-edit-fixture";
import { InMemoryOrderRepository } from "./in-memory-order-repository";
import { OrderEventTranslator } from "./order-event-translator";
import { PrismaOrderRepository } from "./prisma-order-repository";

const url = process.env["DATABASE_URL_TEST"];
const clock = { now: () => new Date("2026-12-26T00:00:00.000Z") };
const context = rootEventContext({ generate: () => randomUUID() });
const tenants: string[] = [];
let prisma: Database | undefined;

beforeAll(() => {
  if (url !== undefined) prisma = createTestPrismaClient(url);
});
afterAll(async () => {
  if (prisma === undefined) return;
  const where = { tenantId: { in: tenants } };
  await prisma.orderItem.deleteMany({ where });
  await prisma.orderEvent.deleteMany({ where });
  await prisma.orderShippingAddress.deleteMany({ where });
  await prisma.order.deleteMany({ where });
  await prisma.$disconnect();
});

const fresh = (): string => {
  const tenant = `order-edited-${randomUUID()}`;
  tenants.push(tenant);
  return tenant;
};

interface Layer {
  readonly repo: OrderRepository;
  readonly write: (work: (tx: unknown) => Promise<void>) => Promise<void>;
}
const writer = (store: ConstructorParameters<typeof OutboxWriter>[0]["store"]) =>
  new OutboxWriter({
    store,
    translator: new OrderEventTranslator(),
    serializer: new InMemoryEventSerializer(),
    clock,
    producer: "orders",
  });
const memory = (): Layer => ({
  repo: new InMemoryOrderRepository({ outbox: writer(new InMemoryOutboxStore()), context }),
  write: (work) => work({}),
});
const postgres = (): Layer => {
  const db = prisma as Database;
  const unitOfWork = new PrismaUnitOfWork(db);
  return {
    repo: new PrismaOrderRepository({
      prisma: db,
      outbox: writer(new PrismaOutboxStore(db)) as never,
      context,
    }),
    write: (work) => unitOfWork.run(work),
  };
};

/** A tee (2 x 500.00, 100.00 off) and a mug (1 x 300.00). */
async function seed(layer: Layer) {
  const tenant = fresh();
  const [orderId, tee, mug] = [randomUUID(), randomUUID(), randomUUID()];
  const order = editableOrder(
    [
      orderEditLine(tee, snapshotOf("tee", 50_000), 2, 10_000),
      orderEditLine(mug, snapshotOf("mug", 30_000), 1, 0),
    ],
    {},
    "checkout",
    orderId,
  );
  await layer.write((tx) => layer.repo.save(order, tenant, tx));
  const load = async () => (await layer.repo.findById(orderId, tenant)) as Order;
  return { tenant, orderId, tee, mug, load };
}

function edit(order: Order, changes: Partial<OrderEditChanges>): Order {
  const edited = editedLines(order, { lines: [], add: [], ...changes });
  if (typeof edited === "string") throw new Error(edited);
  const { items, custom } = edited;
  const totals = editedTotals(order, items, {
    shippingMinor: 0,
    tax: { taxMinor: 0, included: false },
    custom,
  });
  if (typeof totals === "string") throw new Error(totals);
  order.applyEdit({ items, totals });
  return order;
}

const stored = (order: Order) => ({
  lines: order.items
    .map((item) => [item.snapshot.productId, item.quantity, item.discountMinor])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  total: order.totals?.totalMinor,
});
const BEFORE = {
  lines: [
    ["mug", 1, 0],
    ["tee", 2, 10_000],
  ],
  total: 120_000,
};
const cap = () => ({ id: randomUUID(), snapshot: snapshotOf("cap", 2_000), quantity: 3 });

const layers: [string, () => Layer][] = [["memory", memory]];
if (url !== undefined) layers.push(["Postgres", postgres]);

describe.each(layers)("saveEdited: %s", (_name, make) => {
  let layer: Layer;
  beforeEach(() => {
    expect.hasAssertions();
    layer = make();
  });
  const save = (order: Order, tenant: string) =>
    layer.write((tx) => layer.repo.saveEdited(order, tenant, tx));

  it("raises a line", async () => {
    const { tenant, tee, load } = await seed(layer);
    const before = await load();
    const version = before.version;
    await save(edit(before, { lines: [{ orderItemId: tee, quantity: 3 }] }), tenant);
    const after = await load();
    expect(stored(after)).toEqual({
      lines: [
        ["mug", 1, 0],
        ["tee", 3, 10_000],
      ],
      total: 170_000,
    });
    expect(after.version).toBe(version + 1);
  });

  it("lowers, removes and adds in one edit, and can be edited again", async () => {
    const { tenant, tee, mug, load } = await seed(layer);
    const changes = {
      lines: [
        { orderItemId: tee, quantity: 1 },
        { orderItemId: mug, quantity: 0 },
      ],
      add: [cap()],
    };
    await save(edit(await load(), changes), tenant);
    const after = await load();
    expect(stored(after)).toEqual({
      lines: [
        ["cap", 3, 0],
        ["tee", 1, 5_000],
      ],
      total: 51_000,
    });
    await save(edit(after, { lines: [{ orderItemId: tee, quantity: 2 }] }), tenant);
    expect(stored(await load()).total).toBe(101_000);
  });

  it("the plain save does not store lines", async () => {
    const { tenant, mug, load } = await seed(layer);
    const order = edit(await load(), { lines: [{ orderItemId: mug, quantity: 0 }] });
    expect(stored(await load()).lines).toEqual(BEFORE.lines);
    await layer.write((tx) => layer.repo.save(order, tenant, tx));
    // New totals over old lines: why an edit must use saveEdited.
    expect(stored(await load())).toEqual({ lines: BEFORE.lines, total: 90_000 });
  });

  it("a stale version writes nothing", async () => {
    const { tenant, tee, mug, load } = await seed(layer);
    const stale = await load();
    await save(edit(await load(), { lines: [{ orderItemId: tee, quantity: 3 }] }), tenant);
    const winner = stored(await load());
    await expect(
      save(edit(stale, { lines: [{ orderItemId: mug, quantity: 0 }] }), tenant),
    ).rejects.toBeInstanceOf(ConcurrencyError);
    expect(stored(await load())).toEqual(winner);
  });

  it("another shop's call changes nothing", async () => {
    const { mug, load } = await seed(layer);
    const order = edit(await load(), { lines: [{ orderItemId: mug, quantity: 0 }] });
    await expect(save(order, fresh())).rejects.toBeInstanceOf(ConcurrencyError);
    expect(stored(await load()).lines).toEqual(BEFORE.lines);
  });

  it("refuses an order that was never saved", async () => {
    const order = editableOrder(
      [orderEditLine(randomUUID(), snapshotOf("tee", 1), 1, 0)],
      {},
      "checkout",
      randomUUID(),
    );
    await expect(save(order, fresh())).rejects.toBeInstanceOf(ConcurrencyError);
  });
});

describe.runIf(url !== undefined)("saveEdited: Postgres only", () => {
  let layer: Layer;
  beforeEach(() => {
    expect.hasAssertions();
    layer = postgres();
  });

  it("refuses to write outside the unit of work", async () => {
    const { tenant, load } = await seed(layer);
    await expect(layer.repo.saveEdited(await load(), tenant)).rejects.toThrow("ADR-0003");
  });

  it("two edits of one version at once: exactly one wins, and its lines match its totals", async () => {
    const { tenant, tee, mug, load } = await seed(layer);
    const first = edit(await load(), { lines: [{ orderItemId: tee, quantity: 3 }] });
    const second = edit(await load(), {
      lines: [{ orderItemId: mug, quantity: 0 }],
      add: [cap()],
    });
    const results = await Promise.allSettled(
      [first, second].map((order) => layer.write((tx) => layer.repo.saveEdited(order, tenant, tx))),
    );
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = results.find((result) => result.status === "rejected");
    expect((lost as PromiseRejectedResult).reason).toBeInstanceOf(ConcurrencyError);
    const winner = results[0]?.status === "fulfilled" ? first : second;
    expect(stored(await load())).toEqual(stored(winner));
  });

  it("deletes only this shop's lines of the order", async () => {
    const { tenant, orderId, mug, load } = await seed(layer);
    const db = prisma as Database;
    const foreign = { id: randomUUID(), tenantId: fresh(), orderId };
    await db.orderItem.create({
      data: { ...foreign, productRef: "x", name: "x", unitPriceAmountMinor: 1, quantity: 1 },
    });
    const order = await load();
    const mine = order.items.filter((item) => item.id.toString() !== foreign.id);
    const without = editableOrder(mine, {}, "checkout", orderId);
    const items = mine.filter((item) => item.id.toString() !== mug);
    const totals = editedTotals(without, items, {
      shippingMinor: 0,
      tax: { taxMinor: 0, included: false },
      custom: null,
    });
    if (typeof totals === "string") throw new Error(totals);
    // The stray row is not one of this order's lines, so it is left out of what is applied.
    order.applyEdit({ items, totals });
    await layer.write((tx) => layer.repo.saveEdited(order, tenant, tx));
    expect(await db.orderItem.findUnique({ where: { id: foreign.id } })).not.toBeNull();
    expect(await db.orderItem.findUnique({ where: { id: mug } })).toBeNull();
    await db.orderItem.delete({ where: { id: foreign.id } });
  });
});
