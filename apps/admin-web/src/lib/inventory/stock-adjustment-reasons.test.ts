import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_STOCK_REASON,
  isStockAdjustmentReason,
  STOCK_ADJUSTMENT_REASONS,
  STOCK_NOTE_MAX_LENGTH,
  STOCK_QUANTITY_MAX,
} from "./stock-adjustment-reasons";

beforeEach(() => {
  expect.hasAssertions();
});

const BACKEND = path.resolve(
  __dirname,
  "../../../../../services/inventory/src/domain/stock-adjustment.ts",
);

describe("stock adjustment reasons", () => {
  it("equals the seven literals", () => {
    expect([...STOCK_ADJUSTMENT_REASONS]).toEqual([
      "correction",
      "count",
      "received",
      "return_restock",
      "damaged",
      "theft_or_loss",
      "promotion_or_donation",
    ]);
  });

  it("equals the array parsed from services/inventory/src/domain/stock-adjustment.ts", () => {
    const source = readFileSync(BACKEND, "utf8");
    const block = /STOCK_ADJUSTMENT_REASONS\s*=\s*\[([\s\S]*?)\]\s*as const/.exec(source);
    expect(block).not.toBeNull();
    const parsed = [...(block?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
    expect(parsed).toEqual([...STOCK_ADJUSTMENT_REASONS]);
  });

  it("keeps the note and quantity bounds the backend enforces", () => {
    const source = readFileSync(BACKEND, "utf8");
    expect(source).toMatch(new RegExp(`STOCK_NOTE_MAX_LENGTH = ${STOCK_NOTE_MAX_LENGTH};`));
    expect(source).toMatch(/STOCK_QUANTITY_MAX = 2_147_483_647;/);
    expect(STOCK_QUANTITY_MAX).toBe(2_147_483_647);
  });

  it("DEFAULT_STOCK_REASON is correction", () => {
    expect(DEFAULT_STOCK_REASON).toBe("correction");
  });

  it("recognises only the seven reasons", () => {
    for (const reason of STOCK_ADJUSTMENT_REASONS)
      expect(isStockAdjustmentReason(reason)).toBe(true);
    expect(isStockAdjustmentReason("restock")).toBe(false);
    expect(isStockAdjustmentReason(undefined)).toBe(false);
  });
});
