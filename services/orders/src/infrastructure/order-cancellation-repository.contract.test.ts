import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import type { OrderCancellation } from "../domain/order-cancellation";
import type { OrderCancellationRepository } from "../domain/order-cancellation-repository";
import { orderCancellation } from "../testing/order-cancellation-fixture";
import { id } from "../testing/order-refund-fixture";
import { InMemoryOrderCancellationRepository } from "./in-memory-order-cancellation-repository";
import { PrismaOrderCancellationRepository } from "./prisma-order-cancellation-repository";

const url = process.env["DATABASE_URL_TEST"];
const prisma: Database | undefined = url === undefined ? undefined : createTestPrismaClient(url);
const tenants: string[] = [];

afterAll(async () => {
  if (prisma === undefined) return;
  await prisma.orderCancellation.deleteMany({ where: { tenantId: { in: tenants } } });
  await prisma.$disconnect();
});

const fresh = (): string => {
  const tenant = `order-cancellation-${randomUUID()}`;
  tenants.push(tenant);
  return tenant;
};

interface Layer {
  readonly repo: OrderCancellationRepository;
  readonly write: <T>(work: (tx: unknown) => Promise<T>) => Promise<T>;
}
const layers: [string, () => Layer][] = [
  [
    "memory",
    () => ({ repo: new InMemoryOrderCancellationRepository(), write: (work) => work({}) }),
  ],
];
if (prisma !== undefined) {
  layers.push([
    "Postgres",
    () => ({
      repo: new PrismaOrderCancellationRepository({ prisma }),
      write: (work) => prisma.$transaction((tx) => work(tx)),
    }),
  ]);
}

describe.each(layers)("order cancellations: %s", (_name, make) => {
  let layer: Layer;
  let tenant: string;
  beforeEach(() => {
    expect.hasAssertions();
    layer = make();
    tenant = fresh();
  });
  const insert = (row: OrderCancellation, to = tenant) =>
    layer.write((tx) => layer.repo.insertIfAbsent(row, to, tx));

  it("gives back exactly what was stored", async () => {
    const row = orderCancellation();
    expect(await insert(row)).toBe(true);
    expect(await layer.repo.findByOrder(row.orderId, tenant)).toEqual(row);
  });

  it("stores no note", async () => {
    const row = orderCancellation({ note: null, notifyCustomer: false });
    await insert(row);
    expect(await layer.repo.findByOrder(row.orderId, tenant)).toEqual(row);
  });

  it("an order is cancelled once: a second attempt changes nothing", async () => {
    const row = orderCancellation();
    await insert(row);
    expect(await insert(orderCancellation({ attemptId: id(2), reason: "fraud" }))).toBe(false);
    expect(await layer.repo.findByOrder(row.orderId, tenant)).toEqual(row);
  });

  it("another shop sees nothing of ours and may store the same ids", async () => {
    const other = fresh();
    const row = orderCancellation();
    await insert(row);
    expect(await layer.repo.findByOrder(row.orderId, other)).toBeNull();
    expect(await insert(row, other)).toBe(true);
  });

  it("an id that is not a uuid names nothing", async () => {
    expect(await layer.repo.findByOrder("nope", tenant)).toBeNull();
  });
});

it("the Prisma repository never writes outside the unit of work", async () => {
  const repo = new PrismaOrderCancellationRepository({ prisma: {} as Database });
  await expect(repo.insertIfAbsent(orderCancellation(), "t", undefined)).rejects.toThrow(
    "ADR-0003",
  );
});

describe.runIf(prisma !== undefined)("order cancellations: Postgres only", () => {
  const db = prisma as Database;
  const repo = new PrismaOrderCancellationRepository({ prisma: db });
  const tables = [{ schema: "orders", table: "order_cancellations" }] as const;

  it("two at once: one is stored", async () => {
    const tenant = fresh();
    const stored = await Promise.all(
      [1, 2].map((n) =>
        db.$transaction((tx) =>
          repo.insertIfAbsent(orderCancellation({ attemptId: id(n) }), tenant, tx),
        ),
      ),
    );
    expect([...stored].sort()).toEqual([false, true]);
  });

  it("row security hides the row from another shop and refuses its writes", async () => {
    const [ours, theirs] = [fresh(), fresh()];
    await runWithRlsEnforced(db, ours, tables, (tx) =>
      repo.insertIfAbsent(orderCancellation(), ours, tx),
    );
    expect(await runWithRlsEnforced(db, theirs, tables, (tx) => tx.orderCancellation.count())).toBe(
      0,
    );
    await expect(
      runWithRlsEnforced(db, theirs, tables, (tx) =>
        repo.insertIfAbsent(orderCancellation({ orderId: id(91) }), ours, tx),
      ),
    ).rejects.toThrow();
  });

  it.each([
    ["reason", { reason: "bored" }],
    ["note", { note: "" }],
  ])("the table itself refuses a wrong %s", async (_name, over) => {
    await expect(
      db.orderCancellation.create({
        data: { ...orderCancellation(), ...over, tenantId: fresh() },
      }),
    ).rejects.toThrow(/check constraint/);
  });
});
