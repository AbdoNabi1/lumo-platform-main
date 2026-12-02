/**
 * The seven business reasons a staff member can give for a stock change. Client-safe values with no
 * imports, so a "use client" component, a server action and a test share one list. It mirrors
 * `services/inventory/src/domain/stock-adjustment.ts` (the test reads that file and compares).
 */
export const STOCK_ADJUSTMENT_REASONS = [
  "correction",
  "count",
  "received",
  "return_restock",
  "damaged",
  "theft_or_loss",
  "promotion_or_donation",
] as const;

export type StockAdjustmentReason = (typeof STOCK_ADJUSTMENT_REASONS)[number];

/** Shopify's default reason for a manual change. */
export const DEFAULT_STOCK_REASON: StockAdjustmentReason = "correction";

/** Longest note the API accepts. */
export const STOCK_NOTE_MAX_LENGTH = 200;

/** The API's integer ceiling for any posted quantity. */
export const STOCK_QUANTITY_MAX = 2_147_483_647;

export function isStockAdjustmentReason(value: unknown): value is StockAdjustmentReason {
  return (
    typeof value === "string" && (STOCK_ADJUSTMENT_REASONS as readonly string[]).includes(value)
  );
}
