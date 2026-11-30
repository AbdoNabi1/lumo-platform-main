"use client";

import { useSyncExternalStore } from "react";
import Link from "next/link";
import { ShoppingCartIcon } from "lucide-react";
import { Badge, Button, cn } from "@platform/ui";
import { CART_COUNT_EVENT, bubbleText, readCartCount } from "@/lib/cart-count";
import { formatNumber } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { Dictionary } from "@/messages/en";

function subscribe(onChange: () => void): () => void {
  const onVisible = (): void => {
    if (document.visibilityState === "visible") onChange();
  };
  window.addEventListener(CART_COUNT_EVENT, onChange);
  // Another tab may have changed the cart while this one was hidden.
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("pageshow", onChange);
  return () => {
    window.removeEventListener(CART_COUNT_EVENT, onChange);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("pageshow", onChange);
  };
}

/**
 * The cart count the `morbeh_cart_count` cookie holds (0 when there is none). The server snapshot is
 * always 0, so the cached shell renders (and hydrates) identically for every visitor and the number
 * appears only after mount.
 */
export function useCartCount(): number {
  return useSyncExternalStore(
    subscribe,
    () => readCartCount(document.cookie),
    () => 0,
  );
}

/**
 * The bubble on the cart icon: the cart's total quantity, "99+" above 99, nothing at 0. Absolutely
 * positioned at the inline end (right in LTR, left in RTL) so it never moves the icon. Colours are
 * the existing primary pair; the shape is `Badge`'s own pill.
 */
export function CartCountBadge({
  count,
  locale,
}: {
  readonly count: number;
  readonly locale: Locale;
}) {
  if (count <= 0) return null;
  return (
    <Badge
      aria-hidden="true"
      data-testid="cart-count-badge"
      className={cn(
        "bg-primary text-primary-foreground pointer-events-none absolute end-0 top-0 h-5 min-w-5",
        "justify-center px-1 py-0 tabular-nums leading-none",
      )}
    >
      {bubbleText(count, (value) => formatNumber(locale, value))}
    </Badge>
  );
}

/**
 * The header's cart link: the cart icon plus the count bubble. A Client Component so the count can
 * come from the cookie in the browser — the header around it stays a Server Component in the cached
 * shell and never reads a cart. The link's name becomes "Cart, 3 items" once there are items.
 *
 * `preview` (a view-only preview of the shop) shows no count: the preview's visitor is the owner,
 * and their own cart is not part of what is being previewed.
 */
export function CartLink({
  href,
  t,
  locale,
  preview,
}: {
  readonly href: string;
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly preview: boolean;
}) {
  const stored = useCartCount();
  const count = preview ? 0 : stored;
  const label =
    count <= 0
      ? t.nav.cart
      : count === 1
        ? t.nav.cartOneItem
        : t.nav.cartItems.replace("{count}", formatNumber(locale, count));
  return (
    <Button asChild variant="ghost" size="icon" aria-label={label} className="relative">
      <Link href={href}>
        <ShoppingCartIcon aria-hidden="true" className="size-4" />
        <CartCountBadge count={count} locale={locale} />
      </Link>
    </Button>
  );
}
