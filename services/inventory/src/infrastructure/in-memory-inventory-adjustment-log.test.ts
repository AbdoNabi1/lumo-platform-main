import { beforeEach, describe, expect, it } from "vitest";
import type { InventoryAdjustmentAppend } from "../domain/stock-adjustment";
import {
  fid,
  FIXED_NOW,
  P1,
  P2,
  TENANT_A,
  TENANT_B,
  V1,
  V2A,
  W1,
  W2,
} from "../testing/stock-fixtures";
import { InMemoryInventoryAdjustmentLog } from "./in-memory-inventory-adjustment-log";
import { InMemoryTransaction } from "./in-memory-tenant-unit-of-work";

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
    delta: 1,
    onHandAfter: 5,
    reservedAfter: 0,
    actorId: "staff-1",
    note: null,
    ...overrides,
  };
}

function build(start = FIXED_NOW) {
  let current = start;
  const log = new InMemoryInventoryAdjustmentLog({ clock: { now: () => current } });
  return {
    log,
    setNow: (date: Date) => {
      current = date;
    },
  };
}

describe("InMemoryInventoryAdjustmentLog", () => {
  it("record stamps createdAt from the injected clock", async () => {
    const { log } = build();
    await log.record([append(1)], TENANT_A, {});
    const [row] = await log.list({ first: 10 }, TENANT_A);
    expect(row?.createdAt).toEqual(FIXED_NOW);
    expect(row?.createdAt).not.toBe(FIXED_NOW);
  });

  it("list is newest first with id desc as tie-break at equal createdAt", async () => {
    const { log, setNow } = build();
    await log.record([append(1)], TENANT_A, {});
    await log.record([append(2), append(3)], TENANT_A, {});
    setNow(new Date(FIXED_NOW.getTime() + 1000));
    await log.record([append(4)], TENANT_A, {});
    const rows = await log.list({ first: 10 }, TENANT_A);
    expect(rows.map((row) => row.id)).toEqual([fid(0x304), fid(0x303), fid(0x302), fid(0x301)]);
  });

  it("keyset after-cursor excludes the boundary and pages are disjoint", async () => {
    const { log } = build();
    await log.record([append(1), append(2), append(3), append(4), append(5)], TENANT_A, {});
    const first = await log.list({ first: 2 }, TENANT_A);
    expect(first.map((row) => row.id)).toEqual([fid(0x305), fid(0x304), fid(0x303)]); // first + 1
    const boundary = first[1];
    const second = await log.list(
      {
        first: 2,
        after: { createdAt: boundary?.createdAt.toISOString() ?? "", id: boundary?.id ?? "" },
      },
      TENANT_A,
    );
    expect(second.map((row) => row.id)).toEqual([fid(0x303), fid(0x302), fid(0x301)]);
  });

  it("filters by productId, variantId, warehouseId", async () => {
    const { log } = build();
    await log.record(
      [append(1), append(2, { productRef: P2, variantRef: V2A }), append(3, { warehouseId: W2 })],
      TENANT_A,
      {},
    );
    const ids = async (query: Parameters<typeof log.list>[0]) =>
      (await log.list(query, TENANT_A)).map((row) => row.id).sort();
    expect(await ids({ first: 10, productId: P2 })).toEqual([fid(0x302)]);
    expect(await ids({ first: 10, productId: P1, variantId: V1 })).toEqual([
      fid(0x301),
      fid(0x303),
    ]);
    expect(await ids({ first: 10, warehouseId: W2 })).toEqual([fid(0x303)]);
  });

  it("legacyItemIds adds only null-variant rows of those items", async () => {
    const { log } = build();
    await log.record(
      [
        append(1),
        append(2, { variantRef: null }), // legacy row of item 0x202
        append(3, { variantRef: null }), // legacy row of another item
      ],
      TENANT_A,
      {},
    );
    const rows = await log.list(
      { first: 10, productId: P1, variantId: V1, legacyItemIds: [fid(0x202)] },
      TENANT_A,
    );
    expect(rows.map((row) => row.id).sort()).toEqual([fid(0x301), fid(0x302)]);
    const without = await log.list({ first: 10, productId: P1, variantId: V1 }, TENANT_A);
    expect(without.map((row) => row.id)).toEqual([fid(0x301)]);
  });

  it("tenant B never sees tenant A rows", async () => {
    const { log } = build();
    await log.record([append(1)], TENANT_A, {});
    await log.record([append(2, { tenantId: TENANT_B })], TENANT_B, {});
    expect((await log.list({ first: 10 }, TENANT_B)).map((row) => row.id)).toEqual([fid(0x302)]);
    expect((await log.list({ first: 10 }, TENANT_A)).map((row) => row.id)).toEqual([fid(0x301)]);
  });

  it("record rejects delta 0, negative onHandAfter, reservedAfter above onHandAfter, 201-char note, tenant mismatch", async () => {
    const { log } = build();
    await expect(log.record([append(1, { delta: 0 })], TENANT_A, {})).rejects.toThrow();
    await expect(log.record([append(1, { onHandAfter: -1 })], TENANT_A, {})).rejects.toThrow();
    await expect(log.record([append(1, { reservedAfter: 6 })], TENANT_A, {})).rejects.toThrow();
    await expect(
      log.record([append(1, { note: "x".repeat(201) })], TENANT_A, {}),
    ).rejects.toThrow();
    await expect(log.record([append(1)], TENANT_B, {})).rejects.toThrow();
    expect(await log.list({ first: 10 }, TENANT_A)).toEqual([]);
  });

  it("record without a tx argument does not compile (@ts-expect-error)", async () => {
    const { log } = build();
    // @ts-expect-error `tx` is a required positional argument (history shares the stock transaction)
    await log.record([append(1)], TENANT_A);
    expect(await log.list({ first: 10 }, TENANT_A)).toHaveLength(1);
  });

  it("rollback removes exactly the rows appended through the transaction", async () => {
    const { log } = build();
    const tx = new InMemoryTransaction();
    await log.record([append(1)], TENANT_A, undefined);
    await log.record([append(2), append(3)], TENANT_A, tx);
    await log.record([append(4)], TENANT_A, {}); // another execution
    expect(await log.list({ first: 10 }, TENANT_A)).toHaveLength(4);

    tx.rollback();

    expect((await log.list({ first: 10 }, TENANT_A)).map((row) => row.id).sort()).toEqual([
      fid(0x301),
      fid(0x304),
    ]);
  });
});
