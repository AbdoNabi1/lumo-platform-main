import type { ReactNode } from "react";
import { AlertTriangleIcon, LockIcon } from "lucide-react";
import { Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import type { WarehouseDto } from "@/lib/api/inventory";
import type { StockActionPermissions } from "@/lib/inventory/stock-permissions";
import type { Dictionary } from "@/messages/en";
import {
  CommitReservationForm,
  ReleaseReservationForm,
  ReserveStockForm,
  TransferStockForm,
} from "./inventory-operations-forms";
import { LocationsCard } from "./locations-card";

type Locations =
  | { readonly outcome: "ok"; readonly items: readonly WarehouseDto[] }
  | { readonly outcome: "unauthorized" }
  | { readonly outcome: "error" };

/**
 * The Inventory page body (Wave 3a-2 / T5). The stock table comes first — `stock` is the toolbar and the
 * table, visible to everyone with `inventory:read`, never behind `showAdvanced`. The Locations card (by
 * name, Shopify-style) is the secondary card below it; Add location and Deactivate need
 * `permissions.canManageLocations`. The tools that still ask for ids by hand — stock transfer and
 * reservations — sit under a collapsed "Advanced" section, for the platform team only (`showAdvanced`,
 * from `ADMIN_PLATFORM_TOOLS`) AND only for staff who may reserve: a viewer never sees them. A locations
 * read that fails shows its own state and leaves the rest in place.
 */
export function InventoryView({
  t,
  warehouses,
  permissions,
  stock,
  showAdvanced = false,
}: {
  readonly t: Dictionary;
  readonly warehouses: Locations;
  readonly permissions: StockActionPermissions;
  readonly stock: ReactNode;
  readonly showAdvanced?: boolean;
}) {
  const copy = t.inventoryPage;
  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">{copy.title}</h1>
        <p className="text-muted-foreground mt-1 text-sm">{copy.subtitle}</p>
        <p className="text-muted-foreground mt-1 text-sm">{t.inventoryLevels.help}</p>
      </div>

      <section aria-label={t.inventoryLevels.tableLabel} className="flex flex-col gap-4">
        {stock}
      </section>

      {warehouses.outcome === "ok" ? (
        <LocationsCard
          locations={warehouses.items}
          t={t}
          canManage={permissions.canManageLocations}
        />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>{copy.locationsTitle}</CardTitle>
          </CardHeader>
          <CardContent className="text-muted-foreground flex items-center gap-2 text-sm">
            {warehouses.outcome === "unauthorized" ? (
              <LockIcon aria-hidden="true" className="size-4" />
            ) : (
              <AlertTriangleIcon aria-hidden="true" className="size-4" />
            )}
            <p role="note">
              {warehouses.outcome === "unauthorized"
                ? copy.locationsUnauthorized
                : copy.locationsError}
            </p>
          </CardContent>
        </Card>
      )}

      {showAdvanced && permissions.canReserve && (
        <details className="group flex flex-col gap-6">
          <summary className="text-muted-foreground hover:text-foreground cursor-pointer text-sm font-medium">
            {copy.advanced}
          </summary>
          <div className="mt-6 flex flex-col gap-6">
            <Card>
              <CardHeader>
                <CardTitle>{copy.transferTitle}</CardTitle>
              </CardHeader>
              <CardContent>
                <TransferStockForm t={t} />
              </CardContent>
            </Card>

            <Card>
              <CardHeader>
                <CardTitle>{copy.reservationsTitle}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-6">
                <ReserveStockForm t={t} />
                <ReleaseReservationForm t={t} />
                <CommitReservationForm t={t} />
              </CardContent>
            </Card>
          </div>
        </details>
      )}
    </div>
  );
}
