import Link from "next/link";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, cn } from "@platform/ui";
import type { ProductListItemDto } from "@/lib/api/products";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { stockSummaryLabel, type StockTone } from "@/lib/products/stock-summary";
import type { Dictionary } from "@/messages/en";
import { ProductStatusBadge } from "./product-status-badge";
import { ProductThumb } from "./product-thumb";
import { ProductSelectCheckbox, ProductsSelectAllCheckbox } from "./products-selection";

const TONE_CLASS: Readonly<Record<StockTone, string>> = {
  default: "",
  muted: "text-muted-foreground",
  critical: "text-destructive font-medium",
};

/**
 * The Products list table. The checkbox column exists only when `selectable` is set (the page derives it
 * from the session role: someone who can neither publish nor archive gets no checkboxes at all) and must sit
 * inside a `ProductsSelectionProvider`. The Inventory column reads the API's stock summary through
 * `stockSummaryLabel` (Shopify wording; "—" when the viewer may not see stock, never a fake 0).
 */
export function ProductsTable({
  products,
  t,
  locale,
  selectable = false,
}: {
  readonly products: readonly ProductListItemDto[];
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly selectable?: boolean;
}) {
  return (
    <Table aria-label={t.productsPage.title}>
      <TableHeader>
        <TableRow>
          {selectable && (
            <TableHead className="w-10">
              <ProductsSelectAllCheckbox pageIds={products.map((product) => product.id)} t={t} />
            </TableHead>
          )}
          <TableHead>{t.productsPage.columns.product}</TableHead>
          <TableHead>{t.productsPage.columns.sku}</TableHead>
          <TableHead>{t.productsPage.columns.status}</TableHead>
          <TableHead>{t.productsList.columns.stock}</TableHead>
          <TableHead className="text-end">{t.productsPage.columns.variants}</TableHead>
          <TableHead className="text-end">{t.productsPage.columns.price}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {products.map((product) => {
          const stock = stockSummaryLabel(product, t, locale);
          return (
            <TableRow key={product.id}>
              {selectable && (
                <TableCell className="w-10">
                  <ProductSelectCheckbox productId={product.id} name={product.name} t={t} />
                </TableCell>
              )}
              <TableCell className="font-medium">
                <div className="flex items-center gap-3">
                  <ProductThumb
                    url={product.featuredImage?.url}
                    alt={product.featuredImage?.alt ?? product.name}
                  />
                  <Link
                    href={`/products/${product.id}`}
                    className="hover:text-primary"
                    aria-label={t.productsPage.viewProduct.replace("{name}", product.name)}
                  >
                    <bdi dir="auto">{product.name}</bdi>
                  </Link>
                </div>
              </TableCell>
              <TableCell className="text-muted-foreground font-mono text-xs" dir="ltr">
                {product.sku}
              </TableCell>
              <TableCell>
                <ProductStatusBadge status={product.status} t={t} />
              </TableCell>
              <TableCell className={cn("text-sm tabular-nums", TONE_CLASS[stock.tone])}>
                {stock.text}
              </TableCell>
              <TableCell className="text-end tabular-nums">{product.variantCount}</TableCell>
              <TableCell className="text-end font-medium tabular-nums">
                {product.priceAmountMinor !== null && product.currency !== null
                  ? formatCurrency(locale, product.priceAmountMinor, product.currency)
                  : "—"}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
