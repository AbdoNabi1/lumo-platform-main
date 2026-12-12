import type { Database } from "@platform/db";
import { beforeEach, describe, expect, it } from "vitest";
import { NoOrderNumbers, PrismaOrderNumberReader } from "./order-number-reader.adapter";

beforeEach(() => {
  expect.hasAssertions();
});

const O1 = "00000000-0000-4000-8000-000000000a01";
const O2 = "00000000-0000-4000-8000-000000000a02";
const O3 = "00000000-0000-4000-8000-000000000a03";

type Call =
  | { kind: "delegate"; method: string; args: unknown }
  | { kind: "raw"; values: unknown[] }
  | { kind: "transaction"; event: "begin" | "commit" };

/**
 * Records what the adapter sends and answers from a scripted `orders.orders` table, applying the tenant and the id
 * list of the `where` it receives — enough to prove cross-tenant and missing-order behaviour without emulating SQL.
 */
function recorder(table: { id: string; tenantId: string; orderNumber: string }[]) {
  const calls: Call[] = [];
  const client = {
    order: {
      findMany: (args: { where: { tenantId: string; id: { in: string[] } } }) => {
        calls.push({ kind: "delegate", method: "findMany", args });
        return Promise.resolve(
          table
            .filter(
              (row) => row.tenantId === args.where.tenantId && args.where.id.in.includes(row.id),
            )
            .map((row) => ({ id: row.id, orderNumber: row.orderNumber })),
        );
      },
    },
    $executeRaw: (_strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ kind: "raw", values });
      return Promise.resolve(0);
    },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      calls.push({ kind: "transaction", event: "begin" });
      const result = await fn(client);
      calls.push({ kind: "transaction", event: "commit" });
      return result;
    },
  };
  return { calls, prisma: client as unknown as Database };
}

describe("PrismaOrderNumberReader", () => {
  it("ONE findMany: tenant in the top-level where, ids deduplicated, only id + orderNumber selected (no customer data)", async () => {
    const { prisma, calls } = recorder([{ id: O1, tenantId: "tenant-a", orderNumber: "#1001" }]);
    const numbers = await new PrismaOrderNumberReader({ prisma }).numbers("tenant-a", [O1, O2, O1]);
    const finds = calls.filter((call) => call.kind === "delegate");
    expect(finds).toHaveLength(1);
    expect(finds[0]).toEqual({
      kind: "delegate",
      method: "findMany",
      args: {
        where: { tenantId: "tenant-a", id: { in: [O1, O2] } },
        select: { id: true, orderNumber: true },
      },
    });
    expect([...numbers]).toEqual([[O1, "#1001"]]);
  });

  it("ids that are not UUIDs are dropped BEFORE the id IN read; with none left no query is made", async () => {
    const mixed = recorder([{ id: O2, tenantId: "tenant-a", orderNumber: "#1002" }]);
    const numbers = await new PrismaOrderNumberReader({ prisma: mixed.prisma }).numbers(
      "tenant-a",
      ["not-a-uuid", O2, "", "00000000-0000-4000-8000-00000000000z", "legacy:42"],
    );
    const finds = mixed.calls.filter((call) => call.kind === "delegate");
    expect(finds).toHaveLength(1);
    expect((finds[0] as { args: { where: unknown } }).args.where).toEqual({
      tenantId: "tenant-a",
      id: { in: [O2] },
    });
    expect([...numbers]).toEqual([[O2, "#1002"]]);

    const idle = recorder([]);
    const reader = new PrismaOrderNumberReader({ prisma: idle.prisma });
    expect(await reader.numbers("tenant-a", [])).toEqual(new Map());
    expect(await reader.numbers("tenant-a", ["nope", ""])).toEqual(new Map());
    expect(idle.calls).toEqual([]);
  });

  it("a missing / deleted order is simply absent, never an error and never a made-up number", async () => {
    const { prisma } = recorder([{ id: O1, tenantId: "tenant-a", orderNumber: "#1001" }]);
    const numbers = await new PrismaOrderNumberReader({ prisma }).numbers("tenant-a", [O1, O3]);
    expect(numbers.get(O1)).toBe("#1001");
    expect(numbers.has(O3)).toBe(false);
  });

  it("an order of ANOTHER tenant is refused: the read carries the caller's tenant, so no number comes back", async () => {
    const { prisma, calls } = recorder([
      { id: O1, tenantId: "tenant-a", orderNumber: "#1001" },
      { id: O2, tenantId: "tenant-b", orderNumber: "#B-7" },
    ]);
    const reader = new PrismaOrderNumberReader({ prisma });
    const asB = await reader.numbers("tenant-b", [O1, O2]);
    expect([...asB]).toEqual([[O2, "#B-7"]]);
    expect(asB.has(O1)).toBe(false);
    const asC = await reader.numbers("tenant-c", [O1, O2]);
    expect(asC.size).toBe(0);
    const wheres = calls.flatMap((call) =>
      call.kind === "delegate"
        ? [(call.args as { where: { tenantId: string } }).where.tenantId]
        : [],
    );
    expect(wheres).toEqual(["tenant-b", "tenant-c"]);
  });

  it("blank order numbers are skipped and numbers are trimmed", async () => {
    const { prisma } = recorder([
      { id: O1, tenantId: "tenant-a", orderNumber: "  #1001 " },
      { id: O2, tenantId: "tenant-a", orderNumber: "   " },
    ]);
    const numbers = await new PrismaOrderNumberReader({ prisma }).numbers("tenant-a", [O1, O2]);
    expect([...numbers]).toEqual([[O1, "#1001"]]);
  });

  it("runs through runReadScoped: begin, set_config for the tenant, the read, commit", async () => {
    const { prisma, calls } = recorder([]);
    await new PrismaOrderNumberReader({ prisma }).numbers("tenant-a", [O1]);
    expect(calls.map((call) => call.kind)).toEqual([
      "transaction",
      "raw",
      "delegate",
      "transaction",
    ]);
    const raw = calls[1];
    expect(raw?.kind === "raw" && raw.values).toEqual(["tenant-a"]);
  });

  it("a failing read rejects (the route turns that into 'no numbers')", async () => {
    const failing = {
      order: { findMany: () => Promise.reject(new Error("db down")) },
      $executeRaw: () => Promise.resolve(0),
      $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(failing),
    } as unknown as Database;
    await expect(
      new PrismaOrderNumberReader({ prisma: failing }).numbers("t", [O1]),
    ).rejects.toThrow("db down");
  });

  it("NoOrderNumbers returns an empty map", async () => {
    expect(await new NoOrderNumbers().numbers()).toEqual(new Map());
  });
});
