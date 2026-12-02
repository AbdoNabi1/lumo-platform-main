import type { ReactNode } from "react";
import Link from "next/link";
import { cookies } from "next/headers";
import { AlertTriangleIcon, ArrowLeftIcon, LockIcon, SearchXIcon } from "lucide-react";
import { Button, Card, CardContent } from "@platform/ui";
import { AppShell } from "@/components/app-shell";
import { ProductMediaCard } from "@/components/products/editor/media-card";
import { ProductEditor } from "@/components/products/editor/product-editor";
import { ProductLifecycleActions } from "@/components/products/product-lifecycle-actions";
import { ProductStatusBadge } from "@/components/products/product-status-badge";
import { fetchBrandsPage } from "@/lib/api/brands";
import { fetchCategoriesPage } from "@/lib/api/categories";
import { fetchWarehouses } from "@/lib/api/inventory";
import { fetchProduct, fetchProductInventory } from "@/lib/api/products";
import { storeSettingsOrDefaults } from "@/lib/api/store-settings";
import { getCurrentUser } from "@/lib/auth/current-user";
import { formatDateTime } from "@/lib/format";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import { decodeOpeningStock } from "@/lib/products/opening-stock";
import { buildStockView, UNAVAILABLE_STOCK } from "@/lib/products/stock";
import { getStoreContext, storeUrlForSession } from "@/lib/shell/store-context";

interface ProductDetailPageProps {
  readonly params: Promise<{ readonly productId: string }>;
  readonly searchParams: Promise<{ readonly saved?: string; readonly stock?: string }>;
}

/**
 * The Product Detail screen (Phase A.30), rebuilt in Plan 2C-2 as the one-page, one-save editor.
 * Resolves the real `GET /products/:productId` endpoint. Plan 2B-2 reads the stock (locations and
 * this product's rows) here too, so the quantities sit in the editor itself; a failed stock read
 * degrades to read-only quantities rather than blocking the product.
 */
export default async function ProductDetailPage({ params, searchParams }: ProductDetailPageProps) {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const locale = isLocale(stored) ? stored : DEFAULT_LOCALE;
  const t = dictionaryFor(locale);
  const user = await getCurrentUser();
  const { productId } = await params;
  const { saved, stock: unwrittenStock } = await searchParams;

  const result = await fetchProduct(productId);

  if (result.outcome === "unauthorized") {
    return (
      <AppShell t={t} locale={locale} activeNavId="products" user={user}>
        <StatePanel
          icon={<LockIcon aria-hidden="true" className="size-5" />}
          message={t.productDetail.unauthorized}
          backLabel={t.productDetail.back}
        />
      </AppShell>
    );
  }
  if (result.outcome === "not_found") {
    return (
      <AppShell t={t} locale={locale} activeNavId="products" user={user}>
        <StatePanel
          icon={<SearchXIcon aria-hidden="true" className="size-5" />}
          message={t.productDetail.notFound}
          backLabel={t.productDetail.back}
        />
      </AppShell>
    );
  }
  if (result.outcome === "error") {
    return (
      <AppShell t={t} locale={locale} activeNavId="products" user={user}>
        <StatePanel
          icon={<AlertTriangleIcon aria-hidden="true" className="size-5" />}
          message={t.productDetail.error}
          backLabel={t.productDetail.back}
        />
      </AppShell>
    );
  }

  const product = result.product;

  // The editor's vendor select and categories checklist need the lists — fetched here, server-side
  // (never from the Client Component), and capped to the first page (100). A failed fetch degrades
  // to an empty list; the editor still renders the product's own assigned ids as options.
  const [brandsResult, categoriesResult] = await Promise.all([
    fetchBrandsPage({ first: 100 }),
    fetchCategoriesPage({ first: 100 }),
  ]);
  const brands = brandsResult.outcome === "ok" ? brandsResult.items : [];
  const categories = categoriesResult.outcome === "ok" ? categoriesResult.items : [];

  // Never default a failed read to zeros: Save would write them. Read-only quantities instead.
  const [warehousesResult, inventoryResult, settings, store] = await Promise.all([
    fetchWarehouses(),
    fetchProductInventory(product.id),
    storeSettingsOrDefaults(),
    getStoreContext(),
  ]);
  const stock =
    warehousesResult.outcome === "ok" && inventoryResult.outcome === "ok"
      ? buildStockView(warehousesResult.items, inventoryResult.rows, product.variants)
      : UNAVAILABLE_STOCK;

  // The preview base: this store's own domain, or STOREFRONT_URL only for the default store (never
  // another store's storefront). `null` hides the editor's Preview button.
  const storefrontUrl = storeUrlForSession(store);

  return (
    <AppShell t={t} locale={locale} activeNavId="products" user={user}>
      <div className="mx-auto flex w-full max-w-[1600px] flex-col gap-6">
        <div>
          <Button variant="ghost" size="sm" asChild className="-ms-2 mb-2">
            <Link href="/products">
              <ArrowLeftIcon aria-hidden="true" className="rtl:-scale-x-100" />
              {t.productDetail.back}
            </Link>
          </Button>

          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">{product.name}</h1>
            <ProductStatusBadge status={product.status} t={t} />
          </div>
          <p className="text-muted-foreground mt-1 text-sm">
            {t.productDetail.sku}: <span className="font-mono">{product.sku}</span> ·{" "}
            {t.productDetail.slug}: <span className="font-mono">{product.slug}</span>
          </p>
          {product.scheduledAt !== null && (
            <p className="text-muted-foreground mt-1 text-sm">
              {t.productDetail.scheduledFor.replace(
                "{date}",
                formatDateTime(locale, product.scheduledAt),
              )}
            </p>
          )}
        </div>

        {saved === "partial" && (
          <p role="status" className="text-muted-foreground text-sm">
            {t.productEditor.partiallySaved}
          </p>
        )}

        <ProductEditor
          mode="edit"
          product={product}
          brands={brands}
          categories={categories}
          defaultCurrency={product.variants[0]?.currency ?? settings.currency}
          weightUnit={settings.weightUnit}
          t={t}
          locale={locale}
          stock={stock}
          // Opening quantities the creation could not write come back on their own inputs.
          initialStock={saved === "partial" ? decodeOpeningStock(unwrittenStock) : undefined}
          storefrontUrl={storefrontUrl}
          slots={{
            media: (
              <ProductMediaCard
                productId={product.id}
                productName={product.name}
                media={product.media ?? []}
                t={t}
              />
            ),
            dangerZone: (
              <ProductLifecycleActions productId={product.id} status={product.status} t={t} />
            ),
          }}
        />
      </div>
    </AppShell>
  );
}

function StatePanel({
  icon,
  message,
  backLabel,
}: {
  readonly icon: ReactNode;
  readonly message: string;
  readonly backLabel: string;
}) {
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-6 py-12">
      <Card>
        <CardContent className="text-muted-foreground flex flex-col items-center gap-4 px-4 py-12 text-center sm:px-5">
          {icon}
          <p role="note">{message}</p>
          <Button variant="outline" asChild>
            <Link href="/products">
              <ArrowLeftIcon aria-hidden="true" className="rtl:-scale-x-100" />
              {backLabel}
            </Link>
          </Button>
        </CardContent>
      </Card>
    </div>
  );
}
