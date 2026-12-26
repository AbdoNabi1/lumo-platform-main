import { randomUUID } from "node:crypto";
import type { Database } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { OrderEdit } from "../domain/order-edit-record";
import type { OrderEditRepository } from "../domain/order-edit-repository";
import { orderEdit, orderEditSnapshotFixture } from "../testing/order-edit-record-fixture";
import { id } from "../testing/order-refund-fixture";
import { InMemoryOrderEditRepository } from "./in-memory-order-edit-repository";
import { PrismaOrderEditRepository } from "./prisma-order-edit-repository";

const url = process.env["DATABASE_URL_TEST"];
let prisma: Database | undefined;
const tenants: string[] = [];

beforeAll(() => {
  if (url !== undefined) prisma = createTestPrismaClient(url);
});
afterAll(async () => {
  if (prisma === undefined) return;
  await prisma.orderEdit.deleteMany({ where: { tenantId: { in: tenants } } });
  await prisma.$disconnect();
});

const fresh = (): string => {
  const tenant = `order-edit-${randomUUID()}`;
  tenants.push(tenant);
  return tenant;
};

interface Layer {
  readonly repo: OrderEditRepository;
  readonly write: <T>(work: (tx: unknown) => Promise<T>) => Promise<T>;
}
const layers: [string, () => Layer][] = [
  ["memory", () => ({ repo: new InMemoryOrderEditRepository(), write: (work) => work({}) })],
];
if (url !== undefined) {
  layers.push([
    "Postgres",
    () => ({
      repo: new PrismaOrderEditRepository({ prisma: prisma as Database }),
      write: (work) => (prisma as Database).$transaction((tx) => work(tx)),
    }),
  ]);
}

describe.each(layers)("order edits: %s", (_name, make) => {
  let layer: Layer;
  let tenant: string;
  beforeEach(() => {
    expect.hasAssertions();
    layer = make();
    tenant = fresh();
  });
  const insert = (row: OrderEdit, to = tenant) =>
    layer.write((tx) => layer.repo.insertIfAbsent(row, to, tx));

  it("gives back exactly what was stored", async () => {
    const row = orderEdit();
    expect(await insert(row)).toBe(true);
    expect(await layer.repo.findByAttempt(row.attemptId, tenant)).toEqual(row);
    expect(await layer.repo.listByOrder(row.orderId, tenant)).toEqual([row]);
  });

  it("stores no reason", async () => {
    const row = orderEdit({ reason: null });
    await insert(row);
    expect(await layer.repo.findByAttempt(row.attemptId, tenant)).toEqual(row);
  });

  it("the same attempt again answers false and changes nothing", async () => {
    const row = orderEdit();
    await insert(row);
    expect(await insert(orderEdit({ reason: "other", orderId: id(91) }))).toBe(false);
    expect(await layer.repo.findByAttempt(row.attemptId, tenant)).toEqual(row);
  });

  it("lists the edits of one order, oldest first", async () => {
    const later = orderEdit({ attemptId: id(2), createdAt: new Date("2026-12-27T00:00:00.000Z") });
    const first = orderEdit({ attemptId: id(3) });
    await insert(later);
    await insert(first);
    await insert(orderEdit({ attemptId: id(4), orderId: id(91) }));
    expect(await layer.repo.listByOrder(id(90), tenant)).toEqual([first, later]);
  });

  it("another shop sees nothing of ours and may store the same ids", async () => {
    const other = fresh();
    const row = orderEdit();
    await insert(row);
    expect(await layer.repo.findByAttempt(row.attemptId, other)).toBeNull();
    expect(await layer.repo.listByOrder(row.orderId, other)).toEqual([]);
    expect(await insert(row, other)).toBe(true);
  });

  it("an id that is not a uuid names nothing", async () => {
    expect(await layer.repo.findByAttempt("nope", tenant)).toBeNull();
    expect(await layer.repo.listByOrder("nope", tenant)).toEqual([]);
  });

  it("refuses a row the table would refuse", async () => {
    await expect(insert(orderEdit({ reason: "" }))).rejects.toThrow();
  });
});

it("the Prisma repository never writes outside the unit of work", async () => {
  const repo = new PrismaOrderEditRepository({ prisma: {} as Database });
  await expect(repo.insertIfAbsent(orderEdit(), "t", undefined)).rejects.toThrow("ADR-0003");
});

describe.runIf(url !== undefined)("order edits: Postgres only", () => {
  const tables = [{ schema: "orders", table: "order_edits" }] as const;
  let db: Database;
  let repo: PrismaOrderEditRepository;
  beforeAll(() => {
    db = createTestPrismaClient(url);
    repo = new PrismaOrderEditRepository({ prisma: db });
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  const raw = (over: object, tenant = fresh()) =>
    db.orderEdit.create({
      data: { ...orderEdit(), ...over, tenantId: tenant } as never,
    });

  it("two at once: one is stored", async () => {
    const tenant = fresh();
    const answers = await Promise.all(
      ["a", "b"].map((reason) =>
        db.$transaction((tx) => repo.insertIfAbsent(orderEdit({ reason }), tenant, tx)),
      ),
    );
    expect([...answers].sort()).toEqual([false, true]);
  });

  it("row security hides the row from another shop and refuses its writes", async () => {
    const [ours, theirs] = [fresh(), fresh()];
    await runWithRlsEnforced(db, ours, tables, (tx) => repo.insertIfAbsent(orderEdit(), ours, tx));
    expect(await runWithRlsEnforced(db, theirs, tables, (tx) => tx.orderEdit.count())).toBe(0);
    await expect(
      runWithRlsEnforced(db, theirs, tables, (tx) =>
        repo.insertIfAbsent(orderEdit({ attemptId: id(5) }), ours, tx),
      ),
    ).rejects.toThrow();
  });

  it.each([
    ["an empty reason", { reason: "" }],
    ["a reason above 500", { reason: "x".repeat(501) }],
    ["a before that is not an object", { before: [] }],
    ["an after that is not an object", { after: "x" }],
  ])("the table itself refuses %s", async (_name, over) => {
    await expect(raw(over)).rejects.toThrow(/check constraint/);
  });

  it("a reason of 500 is kept", async () => {
    await expect(raw({ reason: "x".repeat(500) })).resolves.toBeTruthy();
  });

  it("a corrupt row is an error, never 'no edit'", async () => {
    const tenant = fresh();
    await raw({ after: { ...orderEditSnapshotFixture(), totalMinor: "1" } }, tenant);
    await expect(repo.findByAttempt(id(1), tenant)).rejects.toThrow(/Corrupt order edit/);
    await expect(repo.listByOrder(id(90), tenant)).rejects.toThrow(/Corrupt order edit/);
  });
});
