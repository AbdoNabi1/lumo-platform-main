import { beforeEach, describe, expect, it } from "vitest";
import { resolveProductLevels, writableRow, type StockLevelRecord } from "./stock-level-resolution";
import { fid, P1, P2, P3, V1, V2A, V2B, V2C, V3A, V3B, W1, W2 } from "../testing/stock-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

function record(
  n: number,
  productId: string,
  variantId: string | null,
  warehouseId: string,
  onHand: number,
  reserved = 0,
): StockLevelRecord {
  return { itemId: fid(0x200 + n), productId, variantId, warehouseId, onHand, reserved };
}

describe("resolveProductLevels", () => {
  it("exact row wins over a legacy row for the same variant and warehouse", () => {
    const result = resolveProductLevels({
      productId: P1,
      variants: [{ id: V1, tracksInventory: true }],
      records: [record(1, P1, V1, W1, 10, 3), record(2, P1, null, W1, 99)],
    });
    expect(result.byVariant.get(V1)).toEqual([
      {
        itemId: fid(0x201),
        warehouseId: W1,
        onHand: 10,
        reserved: 3,
        available: 7,
        source: "exact",
      },
    ]);
  });

  it("a null row maps to the sole variant when it has no exact row", () => {
    const result = resolveProductLevels({
      productId: P1,
      variants: [{ id: V1, tracksInventory: true }],
      records: [record(1, P1, null, W1, 4, 1)],
    });
    expect(result.byVariant.get(V1)).toEqual([
      {
        itemId: fid(0x201),
        warehouseId: W1,
        onHand: 4,
        reserved: 1,
        available: 3,
        source: "legacy",
      },
    ]);
    expect(result.unassigned).toEqual([]);
  });

  it("exact + legacy on a one-variant product reports the legacy row unassigned and never adds it to the exact level", () => {
    const result = resolveProductLevels({
      productId: P1,
      variants: [{ id: V1, tracksInventory: true }],
      records: [record(1, P1, V1, W1, 10), record(2, P1, null, W1, 5)],
    });
    expect(result.byVariant.get(V1)?.map((level) => level.onHand)).toEqual([10]);
    expect(result.unassigned).toEqual([
      { itemId: fid(0x202), productId: P1, warehouseId: W1, onHand: 5, reserved: 0, available: 5 },
    ]);
  });

  it("exact in one warehouse and legacy in another: the legacy one still maps to the sole variant", () => {
    const result = resolveProductLevels({
      productId: P1,
      variants: [{ id: V1, tracksInventory: true }],
      records: [record(1, P1, V1, W1, 10), record(2, P1, null, W2, 5)],
    });
    expect(result.byVariant.get(V1)?.map((level) => [level.warehouseId, level.source])).toEqual([
      [W1, "exact"],
      [W2, "legacy"],
    ]);
    expect(result.unassigned).toEqual([]);
  });

  it("a null row of a multi-variant product is unassigned and mapped to no variant", () => {
    const result = resolveProductLevels({
      productId: P3,
      variants: [
        { id: V3A, tracksInventory: true },
        { id: V3B, tracksInventory: true },
      ],
      records: [record(1, P3, null, W1, 7, 2)],
    });
    expect(result.byVariant.get(V3A)).toEqual([]);
    expect(result.byVariant.get(V3B)).toEqual([]);
    expect(result.unassigned).toEqual([
      { itemId: fid(0x201), productId: P3, warehouseId: W1, onHand: 7, reserved: 2, available: 5 },
    ]);
  });

  it("mixed tracking: untracked variants resolve too and the caller excludes them from totals", () => {
    const variants = [
      { id: V2A, tracksInventory: true },
      { id: V2B, tracksInventory: true },
      { id: V2C, tracksInventory: false },
    ];
    const result = resolveProductLevels({
      productId: P2,
      variants,
      records: [record(1, P2, V2A, W1, 3), record(2, P2, V2C, W1, 50)],
    });
    expect([...result.byVariant.keys()]).toEqual([V2A, V2B, V2C]);
    expect(result.byVariant.get(V2C)?.map((level) => level.onHand)).toEqual([50]);
    const trackedTotal = variants
      .filter((variant) => variant.tracksInventory)
      .flatMap((variant) => result.byVariant.get(variant.id) ?? [])
      .reduce((sum, level) => sum + level.onHand, 0);
    expect(trackedTotal).toBe(3);
  });

  it("rows of a variant that no longer exists are ignored", () => {
    const result = resolveProductLevels({
      productId: P2,
      variants: [{ id: V2A, tracksInventory: true }],
      records: [record(1, P2, fid(0x2ff), W1, 9), record(2, P2, V2A, W1, 1)],
    });
    expect(result.byVariant.get(V2A)?.map((level) => level.itemId)).toEqual([fid(0x202)]);
    expect(result.unassigned).toEqual([]);
  });

  it("every physical row appears exactly once across byVariant and unassigned", () => {
    const records = [
      record(1, P1, V1, W1, 10),
      record(2, P1, null, W1, 5),
      record(3, P1, null, W2, 2),
    ];
    const result = resolveProductLevels({
      productId: P1,
      variants: [{ id: V1, tracksInventory: true }],
      records,
    });
    const seen = [
      ...[...result.byVariant.values()].flat().map((level) => level.itemId),
      ...result.unassigned.map((level) => level.itemId),
    ].sort();
    expect(seen).toEqual(records.map((r) => r.itemId).sort());
  });
});

describe("writableRow", () => {
  const exact = { variantRef: V3A, tag: "exact" };
  const legacy = { variantRef: null, tag: "legacy" };

  it("returns the exact row", () => {
    expect(writableRow([legacy, exact], { variantId: V3A, productHasSingleVariant: false })).toBe(
      exact,
    );
  });

  it("multi-variant product with only a null row returns null", () => {
    expect(writableRow([legacy], { variantId: V3A, productHasSingleVariant: false })).toBeNull();
    expect(writableRow([legacy], { variantId: V3B, productHasSingleVariant: false })).toBeNull();
  });

  it("single-variant product with only a null row returns that row", () => {
    expect(writableRow([legacy], { variantId: V1, productHasSingleVariant: true })).toBe(legacy);
  });

  it("single-variant with exact AND null rows returns the exact row", () => {
    const exactV1 = { variantRef: V1, tag: "exact" };
    expect(writableRow([legacy, exactV1], { variantId: V1, productHasSingleVariant: true })).toBe(
      exactV1,
    );
  });

  it("no rows returns null", () => {
    expect(writableRow([], { variantId: V1, productHasSingleVariant: true })).toBeNull();
    expect(writableRow([], { variantId: V1, productHasSingleVariant: false })).toBeNull();
  });
});
