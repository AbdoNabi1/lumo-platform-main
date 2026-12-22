import { canonicalRef, positive } from "./check";
import { isPreviewOf, type AcceptPreviewDto, type ReturnDispositionValue } from "./list-dto";

/**
 * Wave 3b-1b-3 — the confirmation summary of an accept decision (R2.3), recomputed on every edit: lines in persisted
 * order, ONE decrementing balance per stock row, only chosen restocks consume it, nothing spills to another row. It is
 * an estimate from the preview; the server recomputes under lock and its outcomes are what happened. Client-safe.
 */

export interface AcceptChoice {
  readonly disposition: ReturnDispositionValue | "";
  /** The stock row the staff member confirmed; `null` = none chosen yet. */
  readonly itemId: string | null;
}

export type SummaryState =
  | "unchosen"
  | "no_stock"
  | "restock"
  | "exhausted"
  | "absent"
  | "location_required"
  | "stale_choice"
  | "unavailable"
  | "pending"
  | "review";

export interface AcceptSummaryLine {
  readonly orderItemRef: string;
  readonly requested: number;
  /** `null` = not known until the line is resolved. */
  readonly applied: number | null;
  readonly shortfall: number | null;
  readonly state: SummaryState;
  /** The row to submit for this line (a confirmed choice is never replaced by another row). */
  readonly itemId: string | null;
  /** False while the preview for this line is unavailable, pending or under review. */
  readonly restockOffered: boolean;
}

const BLOCKING: ReadonlySet<SummaryState> = new Set([
  "unchosen",
  "location_required",
  "stale_choice",
  "unavailable",
  "pending",
  "review",
]);

export function acceptSummary(
  lines: readonly { readonly orderItemRef: string; readonly quantity: number }[],
  preview: AcceptPreviewDto | undefined,
  choices: Readonly<Record<string, AcceptChoice | undefined>>,
): readonly AcceptSummaryLine[] {
  // a preview that does not hold together with these lines is no preview at all: unknown, never zero
  const stated: unknown = preview !== undefined && "lines" in preview ? preview.lines : undefined;
  const readable =
    preview !== undefined && !("unavailable" in preview) && isPreviewOf(stated, lines);
  const previewed = readable ? stated : [];
  const balance = new Map<string, number>();
  for (const line of previewed) {
    for (const row of line.candidates) {
      const id = canonicalRef(row.itemId);
      balance.set(id, Math.min(balance.get(id) ?? row.remaining, row.remaining));
    }
  }

  return lines.map((line) => {
    const facts = previewed.find(
      (entry) => canonicalRef(entry.orderItemRef) === canonicalRef(line.orderItemRef),
    );
    const choice = choices[line.orderItemRef];
    const blockedPool: "unavailable" | "pending" | "review" | null =
      facts === undefined || !positive(line.quantity)
        ? "unavailable"
        : facts.poolState === "pending" || facts.poolState === "review"
          ? facts.poolState
          : null;
    const result = (
      state: SummaryState,
      applied: number | null,
      itemId: string | null = null,
    ): AcceptSummaryLine => ({
      orderItemRef: line.orderItemRef,
      requested: line.quantity,
      applied,
      shortfall:
        applied === null ? null : state === "no_stock" ? 0 : Math.max(0, line.quantity - applied),
      state,
      itemId,
      restockOffered: blockedPool === null,
    });

    if (choice === undefined || choice.disposition === "") return result("unchosen", null);
    if (choice.disposition !== "restock") return result("no_stock", 0);
    if (blockedPool !== null) return result(blockedPool, null);

    const chosen = choice.itemId;
    const rows = facts!.candidates;
    if (chosen !== null && !rows.some((r) => canonicalRef(r.itemId) === canonicalRef(chosen))) {
      return result("stale_choice", null, chosen);
    }
    const row = chosen ?? (rows.length === 1 ? rows[0]!.itemId : null);
    if (row === null) {
      if (rows.length > 1) return result("location_required", null);
      return result(facts!.poolState === "absent" ? "absent" : "exhausted", 0);
    }
    const left = balance.get(canonicalRef(row)) ?? 0;
    const applied = Math.min(line.quantity, left);
    balance.set(canonicalRef(row), left - applied);
    return result(applied === 0 ? "exhausted" : "restock", applied, row);
  });
}

/** Every line has a choice and none is waiting for a location, a new choice or a readable preview. */
export function canSubmitAccept(summary: readonly AcceptSummaryLine[]): boolean {
  return summary.length > 0 && summary.every((line) => !BLOCKING.has(line.state));
}
