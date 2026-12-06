"use client";

import { PencilIcon } from "lucide-react";
import { TableCell } from "@platform/ui";
import { formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { draftKey, previewOf } from "@/lib/inventory/stock-draft-reducer";
import { StockAdjustPopover, type StockCellTarget } from "./stock-adjust-popover";
import { useOptionalStockDrafts } from "./stock-draft-context";

export type StockColumn = "committed" | "available" | "onHand";

/**
 * One numeric cell of the stock table. `editable` marks the Available and On hand cells of a tracked
 * variant at one chosen, active location for staff who may adjust stock: it opens Set to / Adjust by, and a
 * pending change shows its resulting number with a Pending chip until Save. Every other cell — totals under
 * All locations, Committed, anything for a viewer — is plain read-only text.
 */
export function StockCell({
  column,
  value,
  locale,
  editable,
  target,
}: {
  readonly column: StockColumn;
  readonly value: number;
  readonly locale: Locale;
  readonly editable: boolean;
  /** Present for an editable cell: what the change is about and the server's current numbers. */
  readonly target?: StockCellTarget;
}) {
  const drafts = useOptionalStockDrafts();

  if (!editable || target === undefined || drafts === null || column === "committed") {
    return (
      <TableCell className="text-end tabular-nums">
        <span data-stock-cell={column} data-editable={editable ? "true" : "false"}>
          {formatNumber(locale, value)}
        </span>
      </TableCell>
    );
  }

  const copy = drafts.copy;
  const entry = drafts.state.entries.get(draftKey(target));
  // Once sent, refreshed server numbers may already include the change. A refused
  // draft is also only a proposal; neither should masquerade as confirmed stock.
  const preview =
    entry === undefined || (entry.attempt !== "never" && entry.attempt !== "notAttempted")
      ? null
      : previewOf(entry, target.current);
  const shown =
    preview === null ? value : column === "available" ? preview.available : preview.onHand;
  const name = `${target.productTitle}${target.variantTitle === null ? "" : ` / ${target.variantTitle}`}`;

  return (
    <TableCell className="text-end tabular-nums">
      <div className="flex flex-col items-end gap-0.5">
        <StockAdjustPopover
          target={target}
          column={column}
          locale={locale}
          trigger={
            <button
              type="button"
              data-stock-cell={column}
              data-editable="true"
              data-pending={entry === undefined ? "false" : "true"}
              disabled={drafts.state.saving}
              aria-label={`${column === "available" ? copy.editAvailable : copy.editOnHand} — ${name}`}
              className="hover:bg-accent focus-visible:ring-ring inline-flex items-center gap-1.5 rounded-md px-2 py-1 tabular-nums focus-visible:outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-60"
            >
              <PencilIcon aria-hidden="true" className="text-muted-foreground size-3" />
              <span className={entry === undefined ? undefined : "font-semibold"}>
                {formatNumber(locale, shown)}
              </span>
            </button>
          }
        />
        {entry !== undefined && (
          <span className="bg-secondary text-secondary-foreground rounded-full px-2 text-xs">
            {copy.pendingChip}
          </span>
        )}
        {entry?.error != null && (
          <span role="alert" className="text-destructive max-w-48 text-end text-xs">
            {entry.error}
          </span>
        )}
      </div>
    </TableCell>
  );
}
