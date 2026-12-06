import Link from "next/link";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@platform/ui";
import type {
  StockLocationDto,
  UnassignedStockLevelDto,
  VariantStockRowDto,
} from "@/lib/api/inventory";
import type { Locale } from "@/lib/i18n";
import type { Dictionary } from "@/messages/en";
import { ProductThumb } from "@/components/products/product-thumb";
import { HistoryButton } from "./history-button";
import { StockCell } from "./stock-cell";
import { UnassignedStockRow } from "./unassigned-stock-row";

interface Numbers {
  readonly committed: number;
  readonly available: number;
  readonly onHand: number;
}

const ZERO: Numbers = { committed: 0, available: 0, onHand: 0 };

/**
 * What a tracked variant shows: with a chosen location, that location's own row (editable 0 when the
 * variant has none there); under All locations, the totals over the active locations.
 */
function numbersFor(row: VariantStockRowDto, selectedLocationId: string | null): Numbers {
  if (selectedLocationId === null) {
    return row.totals === null
      ? ZERO
      : {
          committed: row.totals.reserved,
          available: row.totals.available,
          onHand: row.totals.onHand,
        };
  }
  const level = row.levels.find((candidate) => candidate.warehouseId === selectedLocationId);
  return level === undefined
    ? ZERO
    : { committed: level.reserved, available: level.available, onHand: level.onHand };
}

/**
 * The Inventory page's table: one line per variant — Product | SKU | Committed | Available | On hand (the
 * stock states Morbeh models; On hand = Available + Committed). Untracked variants say "Not tracked" and
 * have no numbers to change. Cells are editable only for staff who may adjust, with ONE active location
 * chosen; "All locations" is a read-only total. An unassigned (variantless) item of a product shows once,
 * under that product's first visible line.
 */
export function StockLevelsTable({
  t,
  locale,
  rows,
  unassignedLevels,
  locations,
  selectedLocationId,
  canAdjust,
}: {
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly rows: readonly VariantStockRowDto[];
  readonly unassignedLevels: readonly UnassignedStockLevelDto[];
  readonly locations: readonly StockLocationDto[];
  readonly selectedLocationId: string | null;
  readonly canAdjust: boolean;
}) {
  const copy = t.inventoryLevels;
  const selectedLocation =
    selectedLocationId === null
      ? null
      : (locations.find((location) => location.id === selectedLocationId) ?? null);
  const locationNames = new Map(locations.map((location) => [location.id, location.name]));
  const editableLocation = selectedLocation !== null && selectedLocation.status === "active";

  // Each physical item once, grouped by product.
  const seenItems = new Set<string>();
  const unassignedByProduct = new Map<string, UnassignedStockLevelDto[]>();
  for (const level of unassignedLevels) {
    if (seenItems.has(level.itemId)) continue;
    seenItems.add(level.itemId);
    const bucket = unassignedByProduct.get(level.productId);
    if (bucket === undefined) unassignedByProduct.set(level.productId, [level]);
    else bucket.push(level);
  }
  const shownProducts = new Set<string>();

  return (
    <div className="flex flex-col gap-2">
      {canAdjust && locations.length > 0 && selectedLocationId === null && (
        <p className="text-muted-foreground px-4 pt-3 text-sm sm:px-5">{copy.chooseLocationHint}</p>
      )}
      {selectedLocation !== null && selectedLocation.status !== "active" && (
        <p className="text-muted-foreground px-4 pt-3 text-sm sm:px-5">
          {copy.inactiveLocationHint}
        </p>
      )}
      {canAdjust &&
        editableLocation &&
        rows.some(
          (row) =>
            row.tracksInventory &&
            !row.levels.some((level) => level.warehouseId === selectedLocationId),
        ) && (
          <p className="text-muted-foreground px-4 pt-3 text-sm sm:px-5">
            {copy.initializeAvailableHint}
          </p>
        )}
      <Table aria-label={copy.tableLabel}>
        <TableHeader>
          <TableRow>
            <TableHead>{copy.columns.product}</TableHead>
            <TableHead>{copy.columns.sku}</TableHead>
            <TableHead className="text-end">{copy.columns.committed}</TableHead>
            <TableHead className="text-end">{copy.columns.available}</TableHead>
            <TableHead className="text-end">{copy.columns.onHand}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.flatMap((row) => {
            const numbers = row.tracksInventory ? numbersFor(row, selectedLocationId) : ZERO;
            const editable = canAdjust && editableLocation && row.tracksInventory;
            const target =
              editable && selectedLocation !== null
                ? {
                    productId: row.productId,
                    variantId: row.variantId,
                    warehouseId: selectedLocation.id,
                    productTitle: row.productTitle,
                    variantTitle: row.variantTitle,
                    locationName: selectedLocation.name,
                    current: { onHand: numbers.onHand, reserved: numbers.committed },
                  }
                : undefined;
            const lines = [
              <TableRow key={row.variantId}>
                <TableCell className="font-medium">
                  <div className="flex items-center gap-3">
                    <ProductThumb url={row.imageUrl} alt="" />
                    <div className="flex min-w-0 flex-col">
                      <Link href={`/products/${row.productId}`} className="hover:text-primary">
                        <bdi dir="auto">{row.productTitle}</bdi>
                      </Link>
                      {row.variantTitle !== null && (
                        <span className="text-muted-foreground text-xs font-normal">
                          <bdi dir="auto">{row.variantTitle}</bdi>
                        </span>
                      )}
                    </div>
                    {row.tracksInventory && (
                      <HistoryButton
                        productId={row.productId}
                        variantId={row.variantId}
                        name={
                          row.variantTitle === null
                            ? row.productTitle
                            : `${row.productTitle} / ${row.variantTitle}`
                        }
                      />
                    )}
                  </div>
                </TableCell>
                <TableCell className="text-muted-foreground font-mono text-xs">
                  <span dir="ltr">{row.sku}</span>
                </TableCell>
                {row.tracksInventory ? (
                  <>
                    <StockCell
                      column="committed"
                      value={numbers.committed}
                      locale={locale}
                      editable={false}
                    />
                    <StockCell
                      column="available"
                      value={numbers.available}
                      locale={locale}
                      editable={editable}
                      target={target}
                    />
                    <StockCell
                      column="onHand"
                      value={numbers.onHand}
                      locale={locale}
                      editable={
                        editable &&
                        row.levels.some((level) => level.warehouseId === selectedLocationId)
                      }
                      target={target}
                    />
                  </>
                ) : (
                  <>
                    <TableCell className="text-muted-foreground text-end">—</TableCell>
                    <TableCell className="text-muted-foreground text-end text-sm">
                      {copy.notTracked}
                    </TableCell>
                    <TableCell className="text-muted-foreground text-end">—</TableCell>
                  </>
                )}
              </TableRow>,
            ];
            if (!shownProducts.has(row.productId)) {
              shownProducts.add(row.productId);
              for (const level of unassignedByProduct.get(row.productId) ?? []) {
                lines.push(
                  <UnassignedStockRow
                    key={`unassigned-${level.itemId}`}
                    level={level}
                    locationName={
                      selectedLocationId === null
                        ? (locationNames.get(level.warehouseId) ?? null)
                        : null
                    }
                    locale={locale}
                    t={t}
                  />,
                );
              }
            }
            return lines;
          })}
        </TableBody>
      </Table>
    </div>
  );
}
