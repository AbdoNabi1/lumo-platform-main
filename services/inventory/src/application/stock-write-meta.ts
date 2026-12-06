import { err, ok, type Result } from "@platform/types";
import { ValidationError } from "@platform/utils";
import {
  isStockAdjustmentReason,
  STOCK_NOTE_MAX_LENGTH,
  type StockAdjustmentReason,
} from "../domain/stock-adjustment";

/** Fields shared by the three staff stock writes (receive, adjust, transfer). */
export interface StockWriteMeta {
  readonly reason?: StockAdjustmentReason;
  /** At most 200 characters after trimming. */
  readonly note?: string;
  /**
   * The acting staff member's `Principal.id`. History is recorded ONLY when present (A2.3, plan D4): the route
   * injects it AFTER the body spread; actor-less internal calls (seed, order flows) are not logged.
   */
  readonly actorId?: string;
  /**
   * Present ONLY on the new admin path (the route takes it from the validated `StockTarget`): the product has
   * exactly one variant. Absent ⇒ the legacy `resolveStockRow` semantics, unchanged.
   */
  readonly productHasSingleVariant?: boolean;
}

export interface ParsedStockWriteMeta {
  readonly reason: StockAdjustmentReason | undefined;
  /** Trimmed, `null` when blank or absent. */
  readonly note: string | null;
}

/** Invalid reason, a note over 200 characters (or not a string), or a blank-but-present actorId → 422. */
export function parseStockWriteMeta(
  meta: StockWriteMeta,
): Result<ParsedStockWriteMeta, ValidationError> {
  const issues: { readonly field: string; readonly message: string }[] = [];

  if (meta.reason !== undefined && !isStockAdjustmentReason(meta.reason)) {
    issues.push({ field: "reason", message: "is not a known stock adjustment reason" });
  }

  let note: string | null = null;
  if (meta.note !== undefined) {
    if (typeof meta.note !== "string") {
      issues.push({ field: "note", message: "must be a string" });
    } else {
      const trimmed = meta.note.trim();
      if (trimmed.length > STOCK_NOTE_MAX_LENGTH) {
        issues.push({
          field: "note",
          message: `must be at most ${STOCK_NOTE_MAX_LENGTH} characters`,
        });
      } else if (trimmed.length > 0) {
        note = trimmed;
      }
    }
  }

  if (
    meta.actorId !== undefined &&
    (typeof meta.actorId !== "string" || meta.actorId.trim() === "")
  ) {
    issues.push({ field: "actorId", message: "must not be blank" });
  }

  if (issues.length > 0) return err(new ValidationError("Invalid stock change", issues));
  return ok({ reason: meta.reason, note });
}
