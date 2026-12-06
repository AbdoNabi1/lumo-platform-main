import type { ReactNode } from "react";
import { AlertTriangleIcon, LockIcon, PackageIcon, SearchXIcon } from "lucide-react";
import { Card, CardContent } from "@platform/ui";
import { ProductsBulkBar } from "@/components/products/products-bulk-bar";
import { ProductsPagination } from "@/components/products/products-pagination";
import { ProductsSelectionProvider } from "@/components/products/products-selection";
import { ProductsTable } from "@/components/products/products-table";
import { fetchProductsPage } from "@/lib/api/products";
import type { Locale } from "@/lib/i18n";
import type { ProductBulkPermissions } from "@/lib/products/bulk-status";
import {
  hasProductFilters,
  productsQueryFrom,
  type ProductsSearchParams,
} from "@/lib/products/products-list-params";
import type { Dictionary } from "@/messages/en";

/**
 * The resolved half of the Products page, inside `<Suspense>` (the tabs and toolbar stay mounted outside it).
 * A failed read is an error state, never an empty list. The empty-library state belongs to page 1 with no
 * filter only; an empty LATER page (or a filtered one) keeps its pagination so it can be left.
 */
export async function ProductsResults({
  params,
  t,
  locale,
  permissions,
}: {
  readonly params: ProductsSearchParams;
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly permissions: ProductBulkPermissions;
}) {
  const result = await fetchProductsPage(productsQueryFrom(params));

  if (result.outcome === "unauthorized") {
    return (
      <StatePanel
        icon={<LockIcon aria-hidden="true" className="size-5" />}
        message={t.productsPage.unauthorized}
      />
    );
  }
  if (result.outcome === "error") {
    return (
      <StatePanel
        icon={<AlertTriangleIcon aria-hidden="true" className="size-5" />}
        message={t.productsPage.error}
      />
    );
  }

  const pagination = (
    <ProductsPagination
      hasNextPage={result.pageInfo.hasNextPage}
      endCursor={result.pageInfo.endCursor}
      t={t}
    />
  );

  if (result.items.length === 0) {
    const filtered = hasProductFilters(params);
    const onFirstPage = (typeof params.after === "string" ? params.after : "").length === 0;
    if (filtered) {
      return (
        <>
          <StatePanel
            icon={<SearchXIcon aria-hidden="true" className="size-5" />}
            message={t.productsList.emptyFiltered}
          />
          {pagination}
        </>
      );
    }
    if (onFirstPage) {
      return (
        <StatePanel
          icon={<PackageIcon aria-hidden="true" className="size-5" />}
          message={t.productsPage.empty}
        />
      );
    }
    return (
      <>
        <StatePanel
          icon={<PackageIcon aria-hidden="true" className="size-5" />}
          message={t.productsList.emptyPage}
        />
        {pagination}
      </>
    );
  }

  const selectable = permissions.canPublish || permissions.canArchive;
  const table = (
    <ProductsTable products={result.items} t={t} locale={locale} selectable={selectable} />
  );
  return (
    <Card>
      {selectable ? (
        <ProductsSelectionProvider>
          <ProductsBulkBar
            products={result.items.map((product) => ({ id: product.id, name: product.name }))}
            permissions={permissions}
            t={t}
            locale={locale}
          />
          <CardContent className="p-0 sm:p-0">{table}</CardContent>
        </ProductsSelectionProvider>
      ) : (
        <CardContent className="p-0 sm:p-0">{table}</CardContent>
      )}
      <div className="border-border flex items-center justify-between border-t px-4 py-3 sm:px-5">
        {pagination}
      </div>
    </Card>
  );
}

function StatePanel({ icon, message }: { readonly icon: ReactNode; readonly message: string }) {
  return (
    <Card>
      <CardContent className="text-muted-foreground flex flex-col items-center gap-2 px-4 py-16 text-center text-base sm:px-5">
        {icon}
        <p role="note">{message}</p>
      </CardContent>
    </Card>
  );
}
