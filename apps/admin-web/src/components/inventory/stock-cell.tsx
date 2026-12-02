import { TableCell } from "@platform/ui";
import { formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";

export type StockColumn = "committed" | "available" | "onHand";

/**
 * One numeric cell of the stock table. `editable` marks the Available and On hand cells of a tracked
 * variant at one chosen, active location for staff who may adjust stock (the Set to / Adjust by control
 * attaches here); every other cell — totals under All locations, Committed, anything for a viewer — is
 * plain read-only text.
 */
export function StockCell({
  column,
  value,
  locale,
  editable,
}: {
  readonly column: StockColumn;
  readonly value: number;
  readonly locale: Locale;
  readonly editable: boolean;
}) {
  return (
    <TableCell className="text-end tabular-nums">
      <span data-stock-cell={column} data-editable={editable ? "true" : "false"}>
        {formatNumber(locale, value)}
      </span>
    </TableCell>
  );
}
