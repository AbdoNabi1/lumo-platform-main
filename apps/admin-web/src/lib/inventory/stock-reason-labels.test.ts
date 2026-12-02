import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { STOCK_ADJUSTMENT_REASONS, type StockAdjustmentReason } from "./stock-adjustment-reasons";

beforeEach(() => {
  expect.hasAssertions();
});

describe("stock reason labels", () => {
  it("Record<StockAdjustmentReason,string> completeness in en and ar", () => {
    const enReasons: Record<StockAdjustmentReason, string> = en.stockAdjust.reasons;
    const arReasons: Record<StockAdjustmentReason, string> = ar.stockAdjust.reasons;
    for (const reason of STOCK_ADJUSTMENT_REASONS) {
      expect(enReasons[reason].trim().length).toBeGreaterThan(0);
      expect(arReasons[reason].trim().length).toBeGreaterThan(0);
    }
    // no extra labels: the dictionaries hold exactly the seven reasons
    expect(Object.keys(en.stockAdjust.reasons).sort()).toEqual(
      [...STOCK_ADJUSTMENT_REASONS].sort(),
    );
    expect(Object.keys(ar.stockAdjust.reasons).sort()).toEqual(
      [...STOCK_ADJUSTMENT_REASONS].sort(),
    );
  });

  it("uses Shopify's English names and the agreed Arabic terms", () => {
    expect(en.stockAdjust.reasons).toEqual({
      correction: "Correction",
      count: "Count",
      received: "Received",
      return_restock: "Return restock",
      damaged: "Damaged",
      theft_or_loss: "Theft or loss",
      promotion_or_donation: "Promotion or donation",
    });
    expect(ar.stockAdjust.reasons).toEqual({
      correction: "تصحيح",
      count: "جرد",
      received: "استلام بضاعة",
      return_restock: "رجوع مرتجع للمخزون",
      damaged: "تالف",
      theft_or_loss: "سرقة أو فقد",
      promotion_or_donation: "هدية أو ترويج",
    });
    expect(ar.stockAdjust.setTo).toBe("خليه");
    expect(ar.stockAdjust.adjustBy).toBe("غيّر بـ");
    expect(ar.stockAdjust.reasonLabel).toBe("السبب");
    expect(ar.inventoryLevels.columns.committed).toBe("محجوز");
    expect(ar.inventoryLevels.columns.onHand).toBe("في المخزن");
    expect(ar.inventoryLevels.columns.available).toBe("متاح");
  });

  it("client reasons equal the backend seven", () => {
    const source = readFileSync(
      path.resolve(__dirname, "../../../../../services/inventory/src/domain/stock-adjustment.ts"),
      "utf8",
    );
    const block = /STOCK_ADJUSTMENT_REASONS\s*=\s*\[([\s\S]*?)\]\s*as const/.exec(source);
    const backend = [...(block?.[1] ?? "").matchAll(/"([a-z_]+)"/g)].map((match) => match[1]);
    expect([...STOCK_ADJUSTMENT_REASONS]).toEqual(backend);
  });

  it("every plural category of the unsaved-changes label exists in both languages", () => {
    for (const bar of [en.stockAdjust.bar, ar.stockAdjust.bar]) {
      for (const category of ["zero", "one", "two", "few", "many", "other"] as const) {
        expect(bar.unsaved[category].length).toBeGreaterThan(0);
      }
    }
  });
});
