import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import type { OrderRefundRequest } from "../domain/order-refund-request";
import type { OrderRefundRequestRepository } from "../domain/order-refund-request-repository";
import { id } from "../testing/order-refund-fixture";
import { refundRequest } from "../testing/order-refund-request-fixture";
import { InMemoryOrderRefundRequestRepository } from "./in-memory-order-refund-request-repository";
import { PrismaOrderRefundRequestRepository } from "./prisma-order-refund-request-repository";

const url = process.env["DATABASE_URL_TEST"];
const AT = new Date("2026-12-24T10:00:00.000Z");
const prisma: Database | undefined = url === undefined ? undefined : createTestPrismaClient(url);
const tenants: string[] = [];

afterAll(async () => {
  if (prisma === undefined) return;
  const where = { tenantId: { in: tenants } };
  await prisma.orderRefundRequestLine.deleteMany({ where });
  await prisma.orderRefundRequest.deleteMany({ where });
  await prisma.$disconnect();
});

interface Layer {
  readonly repo: OrderRefundRequestRepository;
  readonly write: <T>(work: (tx: unknown) => Promise<T>) => Promise<T>;
}
const layers: [string, () => Layer][] = [
  [
    "memory",
    () => ({ repo: new InMemoryOrderRefundRequestRepository(), write: (work) => work({}) }),
  ],
];
if (prisma !== undefined) {
  layers.push([
    "Postgres",
    () => ({
      repo: new PrismaOrderRefundRequestRepository({ prisma }),
      write: (work) => prisma.$transaction((tx) => work(tx)),
    }),
  ]);
}

describe.each(layers)("order refund requests: %s", (_name, make) => {
  let layer: Layer;
  let tenant: string;
  beforeEach(() => {
    expect.hasAssertions();
    layer = make();
    tenant = `refund-request-${randomUUID()}`;
    tenants.push(tenant, `${tenant}-b`);
  });
  const insert = (request: OrderRefundRequest, to = tenant) =>
    layer.write((tx) => layer.repo.insertIfAbsent(request, to, tx));
  const settle = (n: number, to: "done" | "void", at = AT) =>
    layer.write((tx) => layer.repo.settle(id(n), to, at, tenant, tx));

  it("gives back exactly what was stored, by id, by key and by order", async () => {
    const request = refundRequest(1);
    expect(await insert(request)).toBe(true);
    expect(await layer.repo.findById(request.id, tenant)).toEqual(request);
    expect(await layer.repo.findByKey(request.refundKey, tenant)).toEqual(request);
    expect(await layer.repo.listByOrder(request.orderId, tenant)).toEqual([request]);
  });

  it("stores an amount with no lines and no reason", async () => {
    const request = refundRequest(1, {
      lines: [],
      reason: null,
      shippingMinor: 0,
      notifyCustomer: false,
    });
    expect(await insert(request)).toBe(true);
    expect(await layer.repo.findById(request.id, tenant)).toEqual(request);
  });

  it("the first of two with one id, or one key, stays as it was", async () => {
    const request = refundRequest(1);
    await insert(request);
    expect(await insert(refundRequest(1, { refundKey: "other", amountMinor: 9 }))).toBe(false);
    expect(await insert(refundRequest(2, { refundKey: request.refundKey, lines: [] }))).toBe(false);
    expect(await layer.repo.listByOrder(request.orderId, tenant)).toEqual([request]);
  });

  it("another shop may use the same attempt id and sees nothing of ours", async () => {
    const request = refundRequest(1);
    await insert(request);
    expect(await layer.repo.findById(request.id, `${tenant}-b`)).toBeNull();
    expect(await layer.repo.findByKey(request.refundKey, `${tenant}-b`)).toBeNull();
    expect(await layer.repo.listByOrder(request.orderId, `${tenant}-b`)).toEqual([]);
    expect(await insert(request, `${tenant}-b`)).toBe(true);
    expect(
      await layer.write((tx) => layer.repo.settle(request.id, "done", AT, `${tenant}-b`, tx)),
    ).toBe(true);
    expect((await layer.repo.findById(request.id, tenant))?.state).toBe("open");
  });

  it("lists one order's requests, oldest first", async () => {
    await insert(refundRequest(3));
    await insert(refundRequest(1));
    await insert(refundRequest(2, { orderId: id(91) }));
    expect((await layer.repo.listByOrder(id(90), tenant)).map((row) => row.id)).toEqual([
      id(1),
      id(3),
    ]);
  });

  it("settles once; a paid refund still wins over void, and done is final", async () => {
    await insert(refundRequest(1));
    expect(await settle(1, "void")).toBe(true);
    expect(await settle(1, "void")).toBe(false);
    const paidAt = new Date("2026-12-24T11:00:00.000Z");
    expect(await settle(1, "done", paidAt)).toBe(true);
    expect(await settle(1, "done")).toBe(false);
    expect(await settle(1, "void")).toBe(false);
    expect(await layer.repo.findById(id(1), tenant)).toMatchObject({
      state: "done",
      settledAt: paidAt,
    });
    expect(await settle(2, "done")).toBe(false);
  });

  it("keeps where a line goes back to, then how many units really went", async () => {
    const [first] = refundRequest(1).lines;
    if (first === undefined) throw new Error("the fixture has lines");
    const restock = { itemId: id(70), warehouseId: "main shelf", quantity: null };
    const fulfilled = { ...first, from: "fulfilled" as const, quantity: 2, restock };
    const unshipped = { ...first, from: "unfulfilled" as const, quantity: 1 };
    const request = refundRequest(1, { lines: [fulfilled, unshipped] });
    await insert(request);
    expect(await layer.repo.findById(id(1), tenant)).toEqual(request);

    const record = (quantity: number, of = tenant) =>
      layer.write((tx) =>
        layer.repo.recordRestocked(id(1), [{ orderItemId: first.orderItemId, quantity }], of, tx),
      );
    await expect(record(1, `${tenant}-b`)).rejects.toThrow("restock");
    await record(1);
    expect((await layer.repo.findById(id(1), tenant))?.lines).toEqual([
      { ...fulfilled, restock: { ...restock, quantity: 1 } },
      unshipped,
    ]);
  });

  it("refuses a count for a line that does not go back", async () => {
    await insert(refundRequest(1));
    const line = refundRequest(1).lines.find((one) => one.from === "fulfilled");
    await expect(
      layer.write((tx) =>
        layer.repo.recordRestocked(
          id(1),
          [{ orderItemId: line?.orderItemId ?? "", quantity: 1 }],
          tenant,
          tx,
        ),
      ),
    ).rejects.toThrow("no restock to record");
  });

  it("an id that is not a uuid names nothing", async () => {
    expect(await layer.repo.findById("nope", tenant)).toBeNull();
    expect(await layer.repo.listByOrder("nope", tenant)).toEqual([]);
  });
});

it("the Prisma repository never writes outside the unit of work", async () => {
  const repo = new PrismaOrderRefundRequestRepository({ prisma: {} as Database });
  await expect(repo.insertIfAbsent(refundRequest(1), "t", undefined)).rejects.toThrow("ADR-0003");
  await expect(repo.settle(id(1), "done", AT, "t", undefined)).rejects.toThrow("ADR-0003");
});

describe.runIf(prisma !== undefined)("order refund requests: Postgres only", () => {
  const db = prisma as Database;
  const repo = new PrismaOrderRefundRequestRepository({ prisma: db });
  const tables = [
    { schema: "orders", table: "order_refund_requests" },
    { schema: "orders", table: "order_refund_request_lines" },
  ] as const;
  const fresh = (): string => {
    const tenant = `refund-request-${randomUUID()}`;
    tenants.push(tenant);
    return tenant;
  };

  it("two at once: one stores the request, one settles it", async () => {
    const tenant = fresh();
    const both = <T>(work: (tx: unknown) => Promise<T>) =>
      Promise.all([db.$transaction(work), db.$transaction(work)]);
    const stored = await both((tx) => repo.insertIfAbsent(refundRequest(1), tenant, tx));
    expect([...stored].sort()).toEqual([false, true]);
    const settled = await both((tx) => repo.settle(id(1), "done", AT, tenant, tx));
    expect([...settled].sort()).toEqual([false, true]);
    expect((await repo.findById(id(1), tenant))?.lines).toHaveLength(2);
  });

  it("row security hides both tables from another shop and refuses its writes", async () => {
    const [ours, theirs] = [fresh(), fresh()];
    await runWithRlsEnforced(db, ours, tables, (tx) =>
      repo.insertIfAbsent(refundRequest(1), ours, tx),
    );
    const seen = await runWithRlsEnforced(db, theirs, tables, async (tx) => [
      await tx.orderRefundRequest.count(),
      await tx.orderRefundRequestLine.count(),
    ]);
    expect(seen).toEqual([0, 0]);
    await expect(
      runWithRlsEnforced(db, theirs, tables, (tx) =>
        repo.insertIfAbsent(refundRequest(2), ours, tx),
      ),
    ).rejects.toThrow();
  });

  it.each([
    ["state", { state: "paid" }],
    ["settled time of an open one", { settledAt: AT }],
    ["amount", { amountMinor: 0 }],
    ["shipping", { shippingMinor: -1 }],
    ["currency", { currency: "EG" }],
    ["reason", { reason: "" }],
  ])("the table itself refuses a wrong %s", async (_name, over) => {
    const { lines: _lines, ...row } = refundRequest(1);
    await expect(
      db.orderRefundRequest.create({ data: { ...row, ...over, tenantId: fresh() } }),
    ).rejects.toThrow(/check constraint/);
  });

  it.each([
    ["source", { source: "returned" }],
    ["quantity", { quantity: 0 }],
    ["amount", { amountMinor: -1 }],
  ])("a line with a wrong %s is refused too", async (_name, over) => {
    const tenant = fresh();
    await db.$transaction((tx) => repo.insertIfAbsent(refundRequest(1, { lines: [] }), tenant, tx));
    const line = {
      tenantId: tenant,
      requestId: id(1),
      orderItemId: id(71),
      source: "fulfilled",
      quantity: 1,
      amountMinor: 1,
    };
    await expect(db.orderRefundRequestLine.create({ data: { ...line, ...over } })).rejects.toThrow(
      /check constraint/,
    );
  });
});
