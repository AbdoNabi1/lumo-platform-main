import { Suspense } from "react";
import { cookies } from "next/headers";
import { Card, CardContent, Skeleton } from "@platform/ui";
import { AppShell } from "@/components/app-shell";
import { InventoryView } from "@/components/inventory/inventory-view";
import { PendingBar } from "@/components/inventory/pending-bar";
import { StockLevelsToolbar } from "@/components/inventory/stock-levels-toolbar";
import { fetchWarehouses, type StockLocationDto } from "@/lib/api/inventory";
import { getCurrentUser } from "@/lib/auth/current-user";
import { highestRole, readSession } from "@/lib/auth/session";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import {
  stockLevelsSuspenseKey,
  type InventorySearchParams,
} from "@/lib/inventory/stock-levels-params";
import { stockActionPermissionsFor } from "@/lib/inventory/stock-permissions";
import { showPlatformTools } from "@/lib/platform-tools";
import { InventoryResults } from "./inventory-results";

interface InventoryPageProps {
  readonly searchParams: Promise<InventorySearchParams>;
}

/**
 * The Inventory screen. Wave 3a-2 / T5: the stock table (variants × locations, `?q=&location=&tracked=
 * &after=`) comes first; the shop's locations (`GET /warehouses`) are the secondary card below it; the
 * tools that still take ids by hand — transfer and reservations — live under a collapsed "Advanced"
 * section for the platform team. What the staff member may do is decided here from the session role
 * (fail-closed); the API stays final.
 */
export default async function InventoryPage({ searchParams }: InventoryPageProps) {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const user = await getCurrentUser();
  const params = await searchParams;
  const session = await readSession();
  const permissions = stockActionPermissionsFor(highestRole(session?.roles ?? []));
  const warehouses = await fetchWarehouses();

  // The toolbar sits OUTSIDE Suspense so typing in search is never interrupted by a refetch.
  const pickerLocations: readonly StockLocationDto[] =
    warehouses.outcome === "ok"
      ? warehouses.items.map((warehouse) => ({
          id: warehouse.id,
          name: warehouse.name,
          status: warehouse.status === "active" ? "active" : "inactive",
        }))
      : [];

  return (
    <AppShell t={t} locale={locale} activeNavId="inventory" user={user}>
      <InventoryView
        t={t}
        warehouses={warehouses}
        permissions={permissions}
        showAdvanced={showPlatformTools()}
        stock={
          <>
            <PendingBar locale={locale} />
            <StockLevelsToolbar t={t} locations={pickerLocations} />
            <Suspense key={stockLevelsSuspenseKey(params)} fallback={<StockLevelsSkeleton />}>
              <InventoryResults params={params} t={t} locale={locale} permissions={permissions} />
            </Suspense>
          </>
        }
      />
    </AppShell>
  );
}

function StockLevelsSkeleton() {
  return (
    <Card aria-busy="true">
      <CardContent className="p-0 sm:p-0">
        <div className="flex flex-col">
          {Array.from({ length: 8 }, (_, index) => (
            <div
              key={index}
              className="border-border flex items-center gap-4 border-t px-4 py-3 first:border-t-0 sm:px-5"
            >
              <Skeleton className="size-10 rounded-lg" />
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-4 w-24" />
              <Skeleton className="ms-auto h-4 w-10" />
              <Skeleton className="h-4 w-10" />
              <Skeleton className="h-4 w-10" />
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
