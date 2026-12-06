import { TableCell, TableRow } from "@platform/ui";
import type { UnassignedStockLevelDto } from "@/lib/api/inventory";
import { formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { Dictionary } from "@/messages/en";

/**
 * Stock of a multi-variant product that belongs to no variant (it predates variants, or its variant was
 * removed). Read-only by design: it is counted once here and never in a variant's totals. `locationName`
 * is given under All locations so the line says where the stock is.
 */
export function UnassignedStockRow({
  level,
  locationName,
  locale,
  t,
}: {
  readonly level: UnassignedStockLevelDto;
  readonly locationName: string | null;
  readonly locale: Locale;
  readonly t: Dictionary;
}) {
  const copy = t.inventoryLevels;
  return (
    <TableRow data-unassigned-stock="true" className="bg-muted/30">
      <TableCell className="text-muted-foreground ps-16 text-sm" title={copy.notAssignedHint}>
        <span>{copy.notAssigned}</span>
        {locationName !== null && (
          <>
            {" · "}
            <bdi dir="auto">{locationName}</bdi>
          </>
        )}
      </TableCell>
      <TableCell className="text-muted-foreground text-xs">—</TableCell>
      <TableCell className="text-end tabular-nums">
        {formatNumber(locale, level.reserved)}
      </TableCell>
      <TableCell className="text-end tabular-nums">
        {formatNumber(locale, level.available)}
      </TableCell>
      <TableCell className="text-end tabular-nums">{formatNumber(locale, level.onHand)}</TableCell>
    </TableRow>
  );
}
