import { BusinessRuleError } from "@platform/utils";

/** A single unavailable checkout line, identified as it was in the cart. */
export interface StockShortLine {
  readonly productId: string;
  readonly variantId: string | null;
  readonly title: string | null;
  readonly requested: number;
  readonly available: number;
}

export class OutOfStockError extends BusinessRuleError {
  constructor(
    reason: string,
    readonly lines: readonly StockShortLine[],
  ) {
    super(`OUT_OF_STOCK: ${reason}`, { context: { lines } });
  }
}
