import { beforeEach, describe, expect, it, vi } from "vitest";
import type { InventoryAdjustmentEntry, InventoryAdjustmentQuery } from "@platform/inventory";
import {
  createInMemoryManualOverlapReader,
  MANUAL_OVERLAP_SCOPE,
  ManualOverlapUnavailableError,
  manualReturnRestockAdvisory,
  readManualOverlap,
} from "./return-manual-overlap";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "tenant-a";
const PRODUCT = "00000000-0000-4000-8000-000000000001";
const VARIANT = "00000000-0000-4000-8000-000000000011";
const SINCE = new Date("2026-12-01T10:00:00.123Z");
const TX_MARK = { tx: true };

const txReturning = (rows: unknown) => {
  const queryRaw = vi.fn(async () => rows);
  return { tx: { $queryRaw: queryRaw }, queryRaw };
};
const callOf = (queryRaw: ReturnType<typeof vi.fn>) =>
  queryRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];

describe("readManualOverlap — manual return_restock additions of one variant since the first shipment (R2.3)", () => {
  it("sums only POSITIVE receive/adjust deltas with reason return_restock for exactly this tenant, product and variant at or after the anchor", async () => {
    const { tx, queryRaw } = txReturning([{ total: 7n }]);

    const total = await readManualOverlap(TENANT, PRODUCT, VARIANT, SINCE, tx);

    expect(total).toBe(7);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const call = callOf(queryRaw);
    const sql = call[0].join("?");
    expect(call.slice(1)).toEqual([TENANT, PRODUCT, VARIANT, "2026-12-01T10:00:00.123Z"]);
    expect(sql).toContain('FROM "inventory"."inventory_adjustments"');
    expect(sql).toContain('"tenant_id" = ?');
    expect(sql).toContain('"product_ref" = ?');
    expect(sql).toContain('"variant_ref" = ?');
    expect(sql).toContain(`"kind" IN ('receive', 'adjust')`);
    expect(sql).toContain(`"reason" = 'return_restock'`);
    expect(sql).toContain('"delta" > 0');
    expect(sql).toContain('"created_at" >= ?::timestamp');
  });

  it("has NO order restriction (an unrelated order's manual addition for the SKU counts) and never counts order_return or order_shipment rows", async () => {
    const { tx, queryRaw } = txReturning([{ total: 0n }]);
    await readManualOverlap(TENANT, PRODUCT, VARIANT, SINCE, tx);
    const sql = callOf(queryRaw)[0].join("?");
    expect(sql).not.toContain("order_ref");
    expect(sql).not.toContain("return_request_id");
    expect(sql).not.toContain("order_return");
    expect(sql).not.toContain("order_shipment");
  });

  it("a known zero is a zero (nothing was added manually): the numeric answer, not an absence", async () => {
    expect(
      await readManualOverlap(TENANT, PRODUCT, VARIANT, SINCE, txReturning([{ total: 0n }]).tx),
    ).toBe(0);
    expect(
      await readManualOverlap(TENANT, PRODUCT, VARIANT, SINCE, txReturning([{ total: 0 }]).tx),
    ).toBe(0);
  });

  it("accepts a safe integer number as well as a bigint", async () => {
    expect(
      await readManualOverlap(TENANT, PRODUCT, VARIANT, SINCE, txReturning([{ total: 12 }]).tx),
    ).toBe(12);
  });

  it.each([
    ["negative", [{ total: -1n }]],
    ["fractional", [{ total: 1.5 }]],
    ["NaN", [{ total: Number.NaN }]],
    ["beyond the safe range", [{ total: BigInt(Number.MAX_SAFE_INTEGER) + 1n }]],
    ["a string", [{ total: "7" }]],
    // COALESCE makes SQL NULL impossible: a null (or a missing column) is malformed evidence, never a known zero.
    ["a null total", [{ total: null }]],
    ["a missing total", [{}]],
    ["no row", []],
    ["two rows", [{ total: 1n }, { total: 2n }]],
    ["not an array", undefined],
  ])("%s result is UNAVAILABLE (a typed error), never zero", async (_name, rows) => {
    await expect(
      readManualOverlap(TENANT, PRODUCT, VARIANT, SINCE, txReturning(rows).tx),
    ).rejects.toBeInstanceOf(ManualOverlapUnavailableError);
  });

  it("a database failure propagates untouched (never swallowed into an advisory inside a possibly aborted transaction)", async () => {
    const failure = new Error("db down");
    const tx = {
      $queryRaw: vi.fn(async () => {
        throw failure;
      }),
    };
    await expect(readManualOverlap(TENANT, PRODUCT, VARIANT, SINCE, tx)).rejects.toBe(failure);
  });

  it("a missing tenant, product or variant or an invalid anchor reads nothing and is unavailable", async () => {
    const { tx, queryRaw } = txReturning([{ total: 1n }]);
    for (const args of [
      ["", PRODUCT, VARIANT, SINCE],
      [TENANT, "", VARIANT, SINCE],
      [TENANT, PRODUCT, "", SINCE],
      [TENANT, PRODUCT, VARIANT, new Date(Number.NaN)],
    ] as const) {
      await expect(
        readManualOverlap(args[0], args[1], args[2], args[3], tx),
      ).rejects.toBeInstanceOf(ManualOverlapUnavailableError);
    }
    expect(queryRaw).not.toHaveBeenCalled();
  });
});

describe("manualReturnRestockAdvisory — the {unavailable | known} union the preview publishes", () => {
  const input = { tenantId: TENANT, productRef: PRODUCT, variantRef: VARIANT, since: SINCE };

  it("a known count carries the exact scope name", async () => {
    const read = vi.fn(async () => 3);
    expect(await manualReturnRestockAdvisory(read, input, TX_MARK)).toEqual({
      state: "known",
      quantity: 3,
      scope: MANUAL_OVERLAP_SCOPE,
    });
    expect(MANUAL_OVERLAP_SCOPE).toBe("variant_since_first_shipment");
    expect(read).toHaveBeenCalledWith(TENANT, PRODUCT, VARIANT, SINCE, TX_MARK);
  });

  it("known ZERO is known zero, distinct from unavailable", async () => {
    expect(await manualReturnRestockAdvisory(async () => 0, input, TX_MARK)).toEqual({
      state: "known",
      quantity: 0,
      scope: "variant_since_first_shipment",
    });
  });

  it("a missing anchor (no recorded shipment) is unavailable and nothing is read", async () => {
    const read = vi.fn(async () => 0);
    expect(await manualReturnRestockAdvisory(read, { ...input, since: null }, TX_MARK)).toEqual({
      state: "unavailable",
    });
    expect(read).not.toHaveBeenCalled();
  });

  it("a line with no proven variant is unavailable and nothing is read", async () => {
    const read = vi.fn(async () => 0);
    expect(
      await manualReturnRestockAdvisory(read, { ...input, variantRef: null }, TX_MARK),
    ).toEqual({
      state: "unavailable",
    });
    expect(read).not.toHaveBeenCalled();
  });

  it("an unsafe result (the typed error) is unavailable, not zero", async () => {
    const read = vi.fn(async () => {
      throw new ManualOverlapUnavailableError("unsafe");
    });
    expect(await manualReturnRestockAdvisory(read, input, TX_MARK)).toEqual({
      state: "unavailable",
    });
  });

  it("any OTHER failure propagates: the caller's transaction may be aborted and must be abandoned, not continued", async () => {
    const failure = new Error("db down");
    await expect(
      manualReturnRestockAdvisory(
        async () => {
          throw failure;
        },
        input,
        TX_MARK,
      ),
    ).rejects.toBe(failure);
  });
});

describe("createInMemoryManualOverlapReader — the in-memory twin over the SAME adjustment log (never a synthetic zero)", () => {
  const ANCHOR = SINCE.getTime();
  let seq = 0;
  const row = (over: Partial<InventoryAdjustmentEntry>): InventoryAdjustmentEntry => {
    seq += 1;
    return {
      id: `00000000-0000-4000-8000-${seq.toString(16).padStart(12, "0")}`,
      tenantId: TENANT,
      itemId: "00000000-0000-4000-8000-0000000002ff",
      productRef: PRODUCT,
      variantRef: VARIANT,
      warehouseId: "00000000-0000-4000-8000-000000000101",
      kind: "receive",
      reason: "return_restock",
      delta: 2,
      onHandAfter: 5,
      reservedAfter: 0,
      actorId: "staff-1",
      note: null,
      createdAt: new Date(ANCHOR + 1000 + seq),
      ...over,
    };
  };
  /** A log whose `list` answers newest-first, `first + 1` rows, honouring the cursor (the contract's own paging). */
  const logOf = (rows: readonly InventoryAdjustmentEntry[]) => {
    const list = vi.fn(async (query: InventoryAdjustmentQuery, tenantId: string, _tx?: unknown) => {
      const sorted = rows
        .filter((r) => r.tenantId === tenantId)
        .filter((r) => query.productId === undefined || r.productRef === query.productId)
        .filter((r) => query.variantId === undefined || r.variantRef === query.variantId)
        .filter((r) => r.kind !== "order_shipment" || query.includeOrderShipments === true)
        .filter((r) => r.kind !== "order_return" || query.includeOrderReturns === true)
        .sort(
          (a, b) =>
            b.createdAt.getTime() - a.createdAt.getTime() ||
            (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
        )
        .filter((r) => {
          if (query.after === undefined) return true;
          const t = new Date(query.after.createdAt).getTime();
          return (
            r.createdAt.getTime() < t || (r.createdAt.getTime() === t && r.id < query.after.id)
          );
        });
      return sorted.slice(0, query.first + 1);
    });
    return { log: { list }, list };
  };

  it("sums positive receive and adjust deltas of this tenant, product and variant at or after the anchor, and nothing else", async () => {
    const { log } = logOf([
      row({ delta: 3 }),
      row({ kind: "adjust", delta: 4 }),
      row({ createdAt: new Date(ANCHOR), delta: 5 }),
      row({ createdAt: new Date(ANCHOR - 1), delta: 100 }),
      row({ delta: -6, kind: "adjust" }),
      row({ tenantId: "tenant-b", delta: 100 }),
      row({ productRef: "00000000-0000-4000-8000-0000000000aa", delta: 100 }),
      row({ variantRef: "00000000-0000-4000-8000-0000000000bb", delta: 100 }),
      row({ variantRef: null, delta: 100 }),
      row({ reason: "correction", delta: 100 }),
      row({ kind: "transfer_in", delta: 100 }),
      row({ kind: "order_return", reason: "return_restock", delta: 100, returnRequestId: "r-1" }),
      row({ kind: "order_shipment", reason: "correction", delta: -100, orderRef: "o" }),
    ]);
    const read = createInMemoryManualOverlapReader(log);
    expect(await read(TENANT, PRODUCT, VARIANT, SINCE, TX_MARK)).toBe(12);
  });

  it("an empty log is a KNOWN zero (the log was read and holds nothing), not an absence", async () => {
    const { log } = logOf([]);
    expect(
      await createInMemoryManualOverlapReader(log)(TENANT, PRODUCT, VARIANT, SINCE, TX_MARK),
    ).toBe(0);
  });

  it("reads every page of the log (a long history is not truncated into a smaller number)", async () => {
    const rows = Array.from({ length: 230 }, () => row({ delta: 1 }));
    const { log, list } = logOf(rows);
    expect(
      await createInMemoryManualOverlapReader(log)(TENANT, PRODUCT, VARIANT, SINCE, TX_MARK),
    ).toBe(230);
    expect(list.mock.calls.length).toBeGreaterThan(1);
  });

  it("passes the caller's transaction to the log and refuses unusable arguments like the SQL reader (nothing is read)", async () => {
    const { log, list } = logOf([row({})]);
    const read = createInMemoryManualOverlapReader(log);
    await read(TENANT, PRODUCT, VARIANT, SINCE, TX_MARK);
    expect(list.mock.calls[0]?.[2]).toBe(TX_MARK);
    list.mockClear();
    for (const args of [
      ["", PRODUCT, VARIANT, SINCE],
      [TENANT, "", VARIANT, SINCE],
      [TENANT, PRODUCT, "", SINCE],
      [TENANT, PRODUCT, VARIANT, new Date(Number.NaN)],
    ] as const) {
      await expect(read(args[0], args[1], args[2], args[3], TX_MARK)).rejects.toBeInstanceOf(
        ManualOverlapUnavailableError,
      );
    }
    expect(list).not.toHaveBeenCalled();
  });

  it("a failing log read propagates untouched (never swallowed into a zero)", async () => {
    const failure = new Error("log down");
    const read = createInMemoryManualOverlapReader({
      list: async () => {
        throw failure;
      },
    });
    await expect(read(TENANT, PRODUCT, VARIANT, SINCE, TX_MARK)).rejects.toBe(failure);
  });

  it("an unsafe in-memory sum is unavailable, never a number", async () => {
    const { log } = logOf([
      row({ delta: Number.MAX_SAFE_INTEGER }),
      row({ delta: Number.MAX_SAFE_INTEGER }),
    ]);
    await expect(
      createInMemoryManualOverlapReader(log)(TENANT, PRODUCT, VARIANT, SINCE, TX_MARK),
    ).rejects.toBeInstanceOf(ManualOverlapUnavailableError);
  });
});
