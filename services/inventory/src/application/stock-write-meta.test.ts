import { beforeEach, describe, expect, it } from "vitest";
import { STOCK_ADJUSTMENT_REASONS, type StockAdjustmentReason } from "../domain/stock-adjustment";
import { parseStockWriteMeta } from "./stock-write-meta";

beforeEach(() => {
  expect.hasAssertions();
});

describe("parseStockWriteMeta", () => {
  it("accepts each of the seven reasons", () => {
    for (const reason of STOCK_ADJUSTMENT_REASONS) {
      const parsed = parseStockWriteMeta({ reason });
      expect(parsed.ok && parsed.value.reason).toBe(reason);
    }
  });

  it("accepts no reason and no note", () => {
    const parsed = parseStockWriteMeta({});
    expect(parsed.ok && parsed.value).toEqual({ reason: undefined, note: null });
  });

  it("rejects an unknown reason", () => {
    const parsed = parseStockWriteMeta({ reason: "adjusted" as StockAdjustmentReason });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.code).toBe("VALIDATION");
      expect(parsed.error.message).toBe("Invalid stock change");
      expect(JSON.stringify(parsed.error)).toContain("reason");
    }
  });

  it("note of 200 accepted, 201 rejected", () => {
    const ok200 = parseStockWriteMeta({ note: "x".repeat(200) });
    expect(ok200.ok && ok200.value.note).toBe("x".repeat(200));
    const bad201 = parseStockWriteMeta({ note: "x".repeat(201) });
    expect(bad201.ok).toBe(false);
    expect(parseStockWriteMeta({ note: 42 as unknown as string }).ok).toBe(false);
  });

  it("blank note becomes null and a padded note is trimmed", () => {
    const blank = parseStockWriteMeta({ note: "   " });
    expect(blank.ok && blank.value.note).toBeNull();
    const padded = parseStockWriteMeta({ note: "  recount  " });
    expect(padded.ok && padded.value.note).toBe("recount");
  });

  it("blank actorId rejected", () => {
    expect(parseStockWriteMeta({ actorId: "" }).ok).toBe(false);
    expect(parseStockWriteMeta({ actorId: "   " }).ok).toBe(false);
    expect(parseStockWriteMeta({ actorId: "staff-1" }).ok).toBe(true);
  });
});
