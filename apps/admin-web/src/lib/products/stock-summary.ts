import type { ProductListItemDto } from "@/lib/api/products";
import { formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { Dictionary } from "@/messages/en";

/** How the Inventory cell is drawn: `critical` is the destructive colour for a tracked product with nothing left. */
export type StockTone = "default" | "muted" | "critical";

export interface StockSummary {
  readonly text: string;
  readonly tone: StockTone;
}

/** The em dash for "the API did not tell us" (a viewer without `inventory:read`): never `0`. */
const UNKNOWN = "—";

/**
 * The products list's Inventory column, in Shopify's wording.
 *
 * - `12 in stock` for a single-variant product, `12 in stock for 3 variants` for a product with several
 *   (the number after "for" is the count of TRACKED variants the total sums over; the plural form comes from
 *   the locale's own rules, Arabic has six).
 * - `Inventory not tracked` when no variant tracks quantity.
 * - `—` (muted) when the API redacted the figures (`trackedVariantCount` null) — never a fake `0`.
 * - A tracked product with nothing available reads `0 in stock` in the critical tone.
 */
export function stockSummaryLabel(
  product: Pick<ProductListItemDto, "variantCount" | "trackedVariantCount" | "stockAvailable">,
  t: Dictionary,
  locale: Locale,
): StockSummary {
  const { trackedVariantCount, stockAvailable, variantCount } = product;
  const copy = t.productsList.stock;

  if (trackedVariantCount === null) return { text: UNKNOWN, tone: "muted" };
  if (trackedVariantCount <= 0) return { text: copy.notTracked, tone: "muted" };
  if (stockAvailable === null) return { text: UNKNOWN, tone: "muted" };

  const count = formatNumber(locale, stockAvailable);
  const tone: StockTone = stockAvailable <= 0 ? "critical" : "default";
  if (variantCount <= 1) {
    return { text: copy.inStock.replace("{count}", count), tone };
  }
  const category = new Intl.PluralRules(locale).select(trackedVariantCount);
  const template = copy.inStockForVariants[category];
  return {
    text: template
      .replace("{count}", count)
      .replace("{variants}", formatNumber(locale, trackedVariantCount)),
    tone,
  };
}
