import { Suspense } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { PlusIcon } from "lucide-react";
import { Button, Card, CardContent, Skeleton } from "@platform/ui";
import { AppShell } from "@/components/app-shell";
import { ProductsStatusTabs } from "@/components/products/products-status-tabs";
import { ProductsToolbar, type VendorOption } from "@/components/products/products-toolbar";
import { fetchBrandsPage } from "@/lib/api/brands";
import { getCurrentUser } from "@/lib/auth/current-user";
import { highestRole, readSession } from "@/lib/auth/session";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { productBulkPermissionsFor } from "@/lib/products/bulk-status";
import {
  productsSuspenseKey,
  type ProductsSearchParams,
} from "@/lib/products/products-list-params";
import { ProductsResults } from "./products-results";

/** The vendor filter lists up to this many brands (the API's page; the toolbar keeps an unknown id selectable). */
const VENDOR_OPTIONS = 100;

interface ProductsPageProps {
  readonly searchParams: Promise<ProductsSearchParams>;
}

/**
 * The Products list screen. Wave 3a-2 / T7 adds Shopify's Inventory column, the All | Active | Draft |
 * Archived tabs, the Status / Vendor / Type / Tag filters, the sort and the row checkboxes with bulk status.
 * Same server-component/URL-driven-filters/streaming pattern as the Orders and Customers lists: tab, filters,
 * sort and cursor all live in `?status=&vendor=&type=&tag=&sort=&q=&after=`, the shell renders immediately and
 * only the results resolve inside `<Suspense>`. What the staff member may do in bulk is decided here from the
 * session role (fail-closed); the API stays final. Never falls back to demo data on failure.
 */
export default async function ProductsPage({ searchParams }: ProductsPageProps) {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const user = await getCurrentUser();
  const params = await searchParams;
  const session = await readSession();
  const permissions = productBulkPermissionsFor(highestRole(session?.roles ?? []));

  // The vendor list is a nicety: if it cannot be read the filter simply offers no vendors.
  const brands = await fetchBrandsPage({ first: VENDOR_OPTIONS });
  const vendors: readonly VendorOption[] =
    brands.outcome === "ok"
      ? brands.items.map((brand) => ({ id: brand.id, name: brand.name }))
      : [];

  return (
    <AppShell t={t} locale={locale} activeNavId="products" user={user}>
      <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6">
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">{t.productsPage.title}</h1>
            <p className="text-muted-foreground mt-1 text-sm">{t.productsPage.subtitle}</p>
          </div>
          <Button asChild>
            <Link href="/products/new">
              <PlusIcon aria-hidden="true" />
              {t.productsPage.newProduct}
            </Link>
          </Button>
        </header>

        {/* Tabs and toolbar sit OUTSIDE Suspense so typing in a filter is never interrupted by a refetch. */}
        <div className="flex flex-col gap-4">
          <ProductsStatusTabs params={params} t={t} />
          <ProductsToolbar t={t} vendors={vendors} />
        </div>

        <Suspense key={productsSuspenseKey(params)} fallback={<ProductsTableSkeleton />}>
          <ProductsResults params={params} t={t} locale={locale} permissions={permissions} />
        </Suspense>
      </div>
    </AppShell>
  );
}

function ProductsTableSkeleton() {
  return (
    <Card aria-busy="true">
      <CardContent className="p-0 sm:p-0">
        <div className="flex flex-col">
          {Array.from({ length: 8 }, (_, index) => (
            <div
              key={index}
              className="border-border flex items-center gap-4 border-t px-4 py-3 first:border-t-0 sm:px-5"
            >
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-4 w-24" />
              <Skeleton className="h-5 w-20 rounded-full" />
              <Skeleton className="ms-auto h-4 w-10" />
              <Skeleton className="h-4 w-16" />
            </div>
          ))}
        </div>
      </CardContent>
    </Card>
  );
}
