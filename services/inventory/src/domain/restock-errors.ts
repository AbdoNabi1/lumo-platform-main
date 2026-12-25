import { DomainError } from "@platform/utils";

/**
 * The refusals `RestockReturnedItems` answers with (HTTP 409 through the coordinator's presenter). Both are decided
 * BEFORE the first write, so a caller may map them without any rollback. Precedent:
 * `services/fulfillment/src/domain/errors.ts`.
 */
export const RESTOCK_REFUSAL_CODES = [
  "RESTOCK_LOCATION_REQUIRED",
  "RESTOCK_REVIEW_REQUIRED",
] as const;
export type RestockRefusalCode = (typeof RESTOCK_REFUSAL_CODES)[number];

/** Why automatic restock is refused for a line and staff must review (or take a non-stock disposition). */
export type RestockReviewReason =
  /** the line names no proven non-null effective variant (B4) */
  | "variant_unproven"
  /** a shared row carries ledger evidence of several/unknown variants for this order */
  | "mixed_variant_identity"
  /** restocked > shipped for a pool, or the item ceiling is negative */
  | "inconsistent_balances"
  /** a ledger item no longer exists / was replaced */
  | "item_missing"
  /** the row's (or the ledger's) product is not the line's product */
  | "product_mismatch"
  /** ledger warehouse ≠ the row's current warehouse, or the ledger names several warehouses for one item */
  | "warehouse_mismatch"
  /** the row's current variant is a different non-null variant */
  | "conflicting_variant"
  /** a ledger row of THIS return or refund already exists (never read as a replay, B7) */
  | "return_already_ledgered"
  /** onHand + grouped quantity > STOCK_QUANTITY_MAX */
  | "quantity_overflow";

/** One physical row that still has units of the line's pool to take back, measured BEFORE any allocation. */
export interface RestockCandidate {
  readonly itemId: string;
  readonly warehouseId: string;
  readonly remaining: number;
}

export interface RestockRefusalLine {
  readonly lineRef: string;
  readonly reason?: RestockReviewReason;
  readonly candidates?: readonly RestockCandidate[];
}

/**
 * A request the inventory understood and refuses on a business ground that has its own code. `retryable` is false;
 * `AppError.code` carries the refusal code so a presenter that does not know the class still maps it by `code`.
 */
export class RestockRefusalError extends DomainError {
  readonly retryable = false;
  readonly refusalCode: RestockRefusalCode;
  readonly lines: readonly RestockRefusalLine[];

  constructor(code: RestockRefusalCode, lines: readonly RestockRefusalLine[]) {
    super(`${code}: ${describe(code, lines)}`, { code });
    this.refusalCode = code;
    this.lines = lines;
  }
}

function describe(code: RestockRefusalCode, lines: readonly RestockRefusalLine[]): string {
  const refs = lines.map((line) => line.lineRef).join(", ");
  return code === "RESTOCK_LOCATION_REQUIRED"
    ? `a stock location must be chosen for ${refs}`
    : `the stock identity of ${refs} needs a manual review`;
}
