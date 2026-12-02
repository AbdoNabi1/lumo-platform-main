import type { ReactNode } from "react";
import { AlertTriangleIcon, LockIcon, MapPinIcon, PackageIcon, SearchXIcon } from "lucide-react";
import { Card, CardContent } from "@platform/ui";
import { AdjustmentHistoryDrawer } from "@/components/inventory/adjustment-history-drawer";
import { StockLevelsPagination } from "@/components/inventory/stock-levels-pagination";
import { StockLevelsTable } from "@/components/inventory/stock-levels-table";
import { fetchStockLevels } from "@/lib/api/inventory";
import type { Locale } from "@/lib/i18n";
import type { StockActionPermissions } from "@/lib/inventory/stock-permissions";
import {
  hasStockFilters,
  selectedLocationOf,
  stockLevelsQueryFrom,
  type InventorySearchParams,
} from "@/lib/inventory/stock-levels-params";
import type { Dictionary } from "@/messages/en";

/**
 * The resolved half of the Inventory page, inside `<Suspense>` (the toolbar stays mounted outside it so
 * typing is never interrupted). A failed or malformed read is an error state, NEVER a table of zeros:
 * editable zeros would invite a write over stock nobody could see. The empty-library state belongs to
 * page 1 with no filters only; an empty LATER page keeps its pagination so it can be left.
 */
export async function InventoryResults({
  params,
  t,
  locale,
  permissions,
}: {
  readonly params: InventorySearchParams;
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly permissions: StockActionPermissions;
}) {
  const copy = t.inventoryLevels;
  const result = await fetchStockLevels(stockLevelsQueryFrom(params));

  if (result.outcome === "unauthorized") {
    return (
      <StatePanel
        icon={<LockIcon aria-hidden="true" className="size-5" />}
        message={copy.unauthorized}
      />
    );
  }
  if (result.outcome === "error") {
    return (
      <StatePanel
        icon={<AlertTriangleIcon aria-hidden="true" className="size-5" />}
        message={copy.error}
      />
    );
  }

  const filtered = hasStockFilters(params);
  const onFirstPage = (params.after ?? "").length === 0;
  const empty = result.items.length === 0 && result.unassignedLevels.length === 0;

  if (empty) {
    const pagination = (
      <StockLevelsPagination
        hasNextPage={result.pageInfo.hasNextPage}
        endCursor={result.pageInfo.endCursor}
        t={t}
      />
    );
    if (filtered) {
      return (
        <>
          <StatePanel
            icon={<SearchXIcon aria-hidden="true" className="size-5" />}
            message={copy.emptyFiltered}
          />
          {pagination}
        </>
      );
    }
    if (onFirstPage) {
      return result.locations.length === 0 ? (
        <StatePanel
          icon={<MapPinIcon aria-hidden="true" className="size-5" />}
          message={copy.emptyNoLocations}
          action={
            <a href="#inventory-locations" className="text-primary text-sm underline">
              {copy.addLocationLink}
            </a>
          }
        />
      ) : (
        <StatePanel
          icon={<PackageIcon aria-hidden="true" className="size-5" />}
          message={copy.emptyNoStock}
        />
      );
    }
    return (
      <>
        <StatePanel
          icon={<PackageIcon aria-hidden="true" className="size-5" />}
          message={copy.emptyPage}
        />
        {pagination}
      </>
    );
  }

  const locationNames = new Map(result.locations.map((location) => [location.id, location.name]));
  return (
    <>
      <AdjustmentHistoryDrawer
        rows={result.items.map((row) => ({
          productId: row.productId,
          variantId: row.variantId,
          productTitle: row.productTitle,
          variantTitle: row.variantTitle,
        }))}
        locations={locationNames}
        locale={locale}
        t={t}
      />
      {result.locations.length === 0 && (
        <p role="note" className="text-muted-foreground flex items-center gap-2 text-sm">
          <MapPinIcon aria-hidden="true" className="size-4" />
          {copy.noLocationsBanner}{" "}
          <a href="#inventory-locations" className="text-primary underline">
            {copy.addLocationLink}
          </a>
        </p>
      )}
      <Card>
        <CardContent className="p-0 sm:p-0">
          <StockLevelsTable
            t={t}
            locale={locale}
            rows={result.items}
            unassignedLevels={result.unassignedLevels}
            locations={result.locations}
            selectedLocationId={selectedLocationOf(params)}
            canAdjust={permissions.canAdjust}
          />
        </CardContent>
        <div className="border-border flex items-center justify-between border-t px-4 py-3 sm:px-5">
          <StockLevelsPagination
            hasNextPage={result.pageInfo.hasNextPage}
            endCursor={result.pageInfo.endCursor}
            t={t}
          />
        </div>
      </Card>
    </>
  );
}

function StatePanel({
  icon,
  message,
  action,
}: {
  readonly icon: ReactNode;
  readonly message: string;
  readonly action?: ReactNode;
}) {
  return (
    <Card>
      <CardContent className="text-muted-foreground flex flex-col items-center gap-2 px-4 py-16 text-center text-base sm:px-5">
        {icon}
        <p role="note">{message}</p>
        {action}
      </CardContent>
    </Card>
  );
}
