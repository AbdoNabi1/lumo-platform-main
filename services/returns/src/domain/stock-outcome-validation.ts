import { canonicalRef } from "./return-capacity";
import type { ReturnLineOutcome } from "./value-objects/accept-decision";
import type { ReturnDispositionValue } from "./value-objects/return-disposition";

/** What the decision asked of one returned line (the stock request's line, or a persisted line plus its stored intent). */
export interface StockOutcomeLine {
  readonly orderItemRef: string;
  readonly quantity: number;
  readonly disposition: ReturnDispositionValue;
  /** The explicitly chosen restock item, or `null` when the caller left the choice to the stock side. */
  readonly itemId: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KINDS = ["restocked", "capped", "no_recorded_deduction", "no_stock_effect"];

/**
 * The ONE semantic check of stock outcomes against what was decided. It guards both the live port answer (a failure
 * is a thrown error that rolls the transaction back) and the stored evidence read back from a row (a failure is a
 * corrupt row), so the two can never disagree about what a possible outcome is.
 *
 * The answer must be exactly one outcome per decided line (non-empty), with the right disposition and quantity.
 * Identities are paired (item and warehouse together or neither); a positive applied quantity has both; absence and
 * no stock effect have neither; an explicit restock choice is echoed exactly even on a capped zero; a non-restock
 * line carries no identity. An unchosen, exhausted pool may legitimately answer capped zero with null/null. One item
 * is only ever in one warehouse.
 */
export function isCoherentStockOutcomes(
  lines: readonly StockOutcomeLine[],
  outcomes: unknown,
): outcomes is readonly ReturnLineOutcome[] {
  if (!Array.isArray(outcomes) || lines.length === 0 || outcomes.length !== lines.length)
    return false;
  const seen = new Set<string>();
  const warehouses = new Map<string, string>();
  for (const outcome of outcomes as readonly ReturnLineOutcome[]) {
    if (!outcome || typeof outcome.orderItemRef !== "string") return false;
    const key = canonicalRef(outcome.orderItemRef);
    const line = lines.find((l) => canonicalRef(l.orderItemRef) === key);
    if (
      !line ||
      seen.has(key) ||
      outcome.disposition !== line.disposition ||
      outcome.requestedQuantity !== line.quantity ||
      !Number.isSafeInteger(outcome.appliedQuantity) ||
      outcome.appliedQuantity < 0 ||
      outcome.appliedQuantity > line.quantity ||
      !KINDS.includes(outcome.outcome) ||
      (outcome.itemId !== null &&
        (typeof outcome.itemId !== "string" || !UUID.test(outcome.itemId))) ||
      (outcome.warehouseId !== null &&
        (typeof outcome.warehouseId !== "string" || !UUID.test(outcome.warehouseId))) ||
      (line.disposition !== "restock" &&
        (outcome.outcome !== "no_stock_effect" ||
          outcome.appliedQuantity !== 0 ||
          outcome.itemId !== null ||
          outcome.warehouseId !== null)) ||
      (line.disposition === "restock" && outcome.outcome === "no_stock_effect") ||
      (outcome.outcome === "restocked" && outcome.appliedQuantity !== line.quantity) ||
      (outcome.outcome === "capped" && outcome.appliedQuantity >= line.quantity) ||
      (outcome.outcome === "no_recorded_deduction" && outcome.appliedQuantity !== 0) ||
      (outcome.appliedQuantity > 0 && (!outcome.itemId || !outcome.warehouseId)) ||
      (outcome.itemId === null) !== (outcome.warehouseId === null) ||
      ((outcome.outcome === "no_recorded_deduction" || outcome.outcome === "no_stock_effect") &&
        (outcome.itemId !== null || outcome.warehouseId !== null)) ||
      (line.disposition === "restock" &&
        line.itemId !== null &&
        (outcome.itemId === null || canonicalRef(line.itemId) !== canonicalRef(outcome.itemId)))
    )
      return false;
    if (outcome.itemId !== null && outcome.warehouseId !== null) {
      const item = canonicalRef(outcome.itemId);
      const warehouse = canonicalRef(outcome.warehouseId);
      const previous = warehouses.get(item);
      if (previous !== undefined && previous !== warehouse) return false;
      warehouses.set(item, warehouse);
    }
    seen.add(key);
  }
  return true;
}
