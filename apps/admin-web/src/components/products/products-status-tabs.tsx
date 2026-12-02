import Link from "next/link";
import { cn } from "@platform/ui";
import {
  PRODUCTS_TABS,
  productsStatusOf,
  productsTabHref,
  productsTabOf,
  type ProductsSearchParams,
} from "@/lib/products/products-list-params";
import type { Dictionary } from "@/messages/en";

/**
 * Shopify's tab strip over the Products list: All | Active | Draft | Archived. Each tab is a link
 * (`?status=`), so every view is reachable by URL; search, vendor, type, tag and sort stay on a click, the
 * cursor does not. All is the absence of a status and still lists archived products. A product list narrowed
 * to Unlisted or Scheduled (through the Status filter) has no tab of its own, so no tab claims to be current.
 */
export function ProductsStatusTabs({
  params,
  t,
}: {
  readonly params: ProductsSearchParams;
  readonly t: Dictionary;
}) {
  const current = productsTabOf(productsStatusOf(params));
  return (
    <nav
      aria-label={t.productsList.tabs.label}
      className="border-border flex gap-1 overflow-x-auto border-b"
    >
      {PRODUCTS_TABS.map((tab) => {
        const active = tab === current;
        return (
          <Link
            key={tab}
            href={productsTabHref(tab, params)}
            aria-current={active ? "page" : undefined}
            className={cn(
              "focus-visible:ring-ring -mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium focus-visible:outline-none focus-visible:ring-2",
              active
                ? "border-primary text-foreground"
                : "text-muted-foreground hover:text-foreground border-transparent",
            )}
          >
            {t.productsList.tabs[tab]}
          </Link>
        );
      })}
    </nav>
  );
}
