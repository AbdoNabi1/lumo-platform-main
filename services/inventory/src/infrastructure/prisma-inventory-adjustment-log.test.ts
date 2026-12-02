import { beforeEach, describe, expect, it } from "vitest";
import type { InventoryAdjustmentAppend } from "../domain/stock-adjustment";
import { createRecordingPrisma } from "../testing/recording-prisma";
import { fid, FIXED_NOW, P1, TENANT_A, TENANT_B, V1, W1 } from "../testing/stock-fixtures";
import { PrismaInventoryAdjustmentLog } from "./prisma-inventory-adjustment-log";

beforeEach(() => {
  expect.hasAssertions();
});

function append(
  n: number,
  overrides: Partial<InventoryAdjustmentAppend> = {},
): InventoryAdjustmentAppend {
  return {
    id: fid(0x300 + n),
    tenantId: TENANT_A,
    itemId: fid(0x200 + n),
    productRef: P1,
    variantRef: V1,
    warehouseId: W1,
    kind: "adjust",
    reason: "correction",
    delta: 2,
    onHandAfter: 8,
    reservedAfter: 3,
    actorId: "staff-1",
    note: "recount",
    ...overrides,
  };
}

function row(n: number) {
  return { ...append(n), createdAt: FIXED_NOW };
}

describe("PrismaInventoryAdjustmentLog.record", () => {
  it("record issues ONE createMany with every entry and no createdAt", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.record([append(1), append(2)], TENANT_A, recorder.prisma);

    const calls = recorder.delegateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.delegate).toBe("inventoryAdjustment");
    expect(calls[0]?.method).toBe("createMany");
    const data = (calls[0]?.args as { data: Record<string, unknown>[] }).data;
    expect(data).toHaveLength(2);
    expect(data.map((entry) => entry["id"])).toEqual([fid(0x301), fid(0x302)]);
    for (const entry of data) {
      expect(Object.keys(entry)).not.toContain("createdAt");
      expect(entry["tenantId"]).toBe(TENANT_A);
    }
  });

  it("record throws when tx is undefined or null and opens no transaction of its own", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await expect(log.record([append(1)], TENANT_A, undefined)).rejects.toThrow(/transaction/);
    await expect(log.record([append(1)], TENANT_A, null)).rejects.toThrow(/transaction/);
    expect(recorder.calls).toEqual([]);
  });

  it("record throws on tenant mismatch before any call", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await expect(log.record([append(1)], TENANT_B, recorder.prisma)).rejects.toThrow();
    await expect(
      log.record([append(1, { delta: 0 })], TENANT_A, recorder.prisma),
    ).rejects.toThrow();
    expect(recorder.calls).toEqual([]);
  });

  it("record with no entries writes nothing", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.record([], TENANT_A, recorder.prisma);
    expect(recorder.calls).toEqual([]);
  });
});

describe("PrismaInventoryAdjustmentLog.list", () => {
  function findManyArgs(recorder: ReturnType<typeof createRecordingPrisma>) {
    const call = recorder.delegateCalls().find((entry) => entry.method === "findMany");
    return call?.args as {
      where: Record<string, unknown>;
      orderBy: unknown;
      take: number;
    };
  }

  it("list inside a tx reuses it", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.list({ first: 10 }, TENANT_A, recorder.prisma);
    expect(recorder.calls.some((call) => call.kind === "transaction")).toBe(false);
    expect(recorder.calls.some((call) => call.kind === "raw")).toBe(false);
    expect(recorder.delegateCalls()).toHaveLength(1);
  });

  it("list outside a tx runs set_config first then findMany", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.list({ first: 10 }, TENANT_A);
    expect(recorder.calls.map((call) => call.kind)).toEqual([
      "transaction",
      "raw",
      "delegate",
      "transaction",
    ]);
    const raw = recorder.calls[1];
    expect(raw?.kind === "raw" && raw.values).toEqual([TENANT_A]);
  });

  it("list where always names tenantId and maps filters to productRef/variantRef/warehouseId", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.list({ first: 10 }, TENANT_A, recorder.prisma);
    expect(findManyArgs(recorder).where).toEqual({ tenantId: TENANT_A });

    const filtered = createRecordingPrisma();
    await new PrismaInventoryAdjustmentLog({ prisma: filtered.prisma }).list(
      { first: 10, productId: P1, variantId: V1, warehouseId: W1 },
      TENANT_A,
      filtered.prisma,
    );
    expect(findManyArgs(filtered).where).toEqual({
      tenantId: TENANT_A,
      productRef: P1,
      variantRef: V1,
      warehouseId: W1,
    });
  });

  it("orderBy is createdAt desc then id desc and take is first+1", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.list({ first: 25 }, TENANT_A, recorder.prisma);
    const args = findManyArgs(recorder);
    expect(args.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    expect(args.take).toBe(26);
  });

  it("keyset where is OR[{createdAt lt}, {createdAt equals and id lt}]", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.list(
      { first: 10, after: { createdAt: FIXED_NOW.toISOString(), id: fid(0x305) } },
      TENANT_A,
      recorder.prisma,
    );
    expect(findManyArgs(recorder).where).toEqual({
      tenantId: TENANT_A,
      AND: [
        {
          OR: [{ createdAt: { lt: FIXED_NOW } }, { createdAt: FIXED_NOW, id: { lt: fid(0x305) } }],
        },
      ],
    });
  });

  it("legacyItemIds where is OR[{variantRef: variantId}, {variantRef: null, itemId in ids}] and still carries tenantId", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.list(
      { first: 10, productId: P1, variantId: V1, legacyItemIds: [fid(0x201), fid(0x202)] },
      TENANT_A,
      recorder.prisma,
    );
    expect(findManyArgs(recorder).where).toEqual({
      tenantId: TENANT_A,
      productRef: P1,
      AND: [
        {
          OR: [{ variantRef: V1 }, { variantRef: null, itemId: { in: [fid(0x201), fid(0x202)] } }],
        },
      ],
    });
  });

  it("maps rows to entries (Date createdAt, null actor/note preserved)", async () => {
    const recorder = createRecordingPrisma({
      "inventoryAdjustment.findMany": [
        row(1),
        { ...row(2), actorId: null, note: null, variantRef: null },
      ],
    });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    const entries = await log.list({ first: 10 }, TENANT_A, recorder.prisma);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.createdAt).toBeInstanceOf(Date);
    expect(entries[0]).toEqual(row(1));
    expect(entries[1]?.actorId).toBeNull();
    expect(entries[1]?.note).toBeNull();
    expect(entries[1]?.variantRef).toBeNull();
  });
});
