import { cookies } from "next/headers";
import Link from "next/link";
import { AlertTriangleIcon, ArrowLeftIcon, ShoppingCartIcon } from "lucide-react";
import { CartCountSync } from "@/components/cart-count-sync";
import { CartConflictNotice, CartConflictProvider } from "@/components/cart-conflict-notice";
import { CartFreshness } from "@/components/cart-freshness";
import { CartView } from "@/components/cart-view";
import { StatePanel } from "@/components/state-panel";
import { GUEST_SESSION_COOKIE, resolveCurrentCart } from "@/lib/cart";
import { AvailabilityBook } from "@/lib/catalog";
import { CART_WRITE_STAMP_COOKIE, parseCartWriteStamp } from "@/lib/cart-count";
import { loadCheckoutSettings } from "@/lib/checkout-settings";
import { DEFAULT_PUBLIC_CHECKOUT_SETTINGS } from "@/lib/checkout-settings-model";
import { dictionaryFor } from "@/lib/i18n";
import { getPreviewToken, getRequestLocale } from "@/lib/request-locale";

/**
 * Cart page (Phase 17.1 — Guest Cart Foundation). Renders the shopper's OWN current cart, resolved
 * entirely from the guest session cookie (`GUEST_SESSION_COOKIE`) via `GET /public/carts/current`
 * — no `?cartId=` query param, no cart-id-holding cookie. A Server Component only ever READS this
 * cookie (Next.js forbids setting one outside a Server Action/Route Handler); the cookie is minted
 * the first time a shopper adds an item (`app/(store)/cart/actions.ts`), so a session-less visit here is
 * simply the empty state, never an error and never a reason to create anything.
 *
 * Mutation controls (quantity/remove/clear) live in `CartView`, a Client Component calling the
 * Server Actions in `app/(store)/cart/actions.ts` directly.
 */
export default async function CartPage() {
  const jar = await cookies();
  const locale = await getRequestLocale();
  const t = dictionaryFor(locale);
  // Ruling 15: a preview is view-only, and the owner's own cart is not part of it.
  if ((await getPreviewToken()) !== null)
    return (
      <main className="mx-auto flex max-w-2xl flex-col gap-6 p-8">
        <StatePanel
          icon={<ShoppingCartIcon className="size-6" />}
          title={t.preview.unavailable}
          body={t.preview.banner}
        />
      </main>
    );
  const sessionRef = jar.get(GUEST_SESSION_COOKIE)?.value;
  // The cart write stamp this request carried, echoed to the client so a render that Next's Router
  // Cache hands back later (Back after an add) can be told from a fresh one (see CartFreshness).
  const renderedStamp = parseCartWriteStamp(jar.get(CART_WRITE_STAMP_COOKIE)?.value);

  // Wave 2a: the shop's add-to-cart limit caps the quantity stepper; read fresh, defaults if it fails.
  // Read together with the cart (they do not depend on each other) instead of after it: a visitor
  // with no session has no cart and needs no settings read; an empty or unreadable cart drops the
  // settings it asked for in parallel.
  const [result, loadedSettings] = await Promise.all([
    resolveCurrentCart(sessionRef),
    sessionRef === undefined || sessionRef.length === 0
      ? Promise.resolve(DEFAULT_PUBLIC_CHECKOUT_SETTINGS)
      : loadCheckoutSettings(),
  ]);
  const settings =
    result.status === "error" || result.status === "empty"
      ? DEFAULT_PUBLIC_CHECKOUT_SETTINGS
      : loadedSettings;

  const stockCaps: Record<string, number> = {};
  if (result.status === "ok") {
    const limited = result.lines.filter(
      (line) => line.sellableWhenOutOfStock === false && line.inventoryVariantId !== undefined,
    );
    if (result.cart.items.length > 0 && limited.length > 0) {
      const book = await AvailabilityBook.load();
      if (book !== null) {
        for (const line of limited) {
          const stock = book.resolve(
            line.inventoryProductId ?? line.productId,
            line.inventoryVariantId,
          );
          if (stock.status === "ok" && Number.isFinite(stock.available)) {
            stockCaps[line.variantId ?? line.productId] = stock.available;
          }
        }
      }
    }
  }

  // The header bubble's cookie follows what this page just read (a stale cookie self-heals); an
  // unreadable cart (`error`) says nothing, so the cookie is left alone.
  const total =
    result.status === "empty"
      ? 0
      : result.status === "ok"
        ? result.lines.reduce((sum, line) => sum + line.quantity, 0)
        : null;

  return (
    <main className="mx-auto flex max-w-2xl flex-col gap-6 p-8">
      <CartConflictProvider>
        <CartFreshness renderedStamp={renderedStamp}>
          {total === null ? null : <CartCountSync count={total} renderedStamp={renderedStamp} />}
          <CartConflictNotice t={t} />
          <Link href="/" className="text-muted-foreground inline-flex items-center gap-1.5 text-sm">
            <ArrowLeftIcon aria-hidden="true" className="size-4 rtl:rotate-180" />
            {t.cart.backToShop}
          </Link>

          {result.status === "error" ? (
            <StatePanel
              icon={<AlertTriangleIcon className="size-6" />}
              title={t.cart.errorTitle}
              body={t.cart.errorBody}
              action={{ href: "/", label: t.cart.backToShop }}
            />
          ) : result.status === "empty" || result.cart.items.length === 0 ? (
            <StatePanel
              icon={<ShoppingCartIcon className="size-6" />}
              title={t.cart.emptyTitle}
              body={t.cart.emptyBody}
              action={{ href: "/", label: t.cart.backToShop }}
            />
          ) : (
            <CartView
              cart={result.cart}
              lines={result.lines}
              t={t}
              locale={locale}
              settings={settings}
              stockCaps={stockCaps}
            />
          )}
        </CartFreshness>
      </CartConflictProvider>
    </main>
  );
}
