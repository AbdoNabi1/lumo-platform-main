"use client";

import { useEffect } from "react";
import { cartCountCookieAssignment, notifyCartChanged, readCartCount } from "@/lib/cart-count";

/**
 * Self-heals the header bubble. The cart page has just read the real cart on the server; if the
 * `morbeh_cart_count` cookie disagrees (an order was placed in another tab, the cart expired, a
 * stale cookie) this writes the real total and tells the bubble. A Server Component cannot set a
 * cookie, hence this tiny Client Component. Renders nothing.
 */
export function CartCountSync({ count }: { readonly count: number }) {
  useEffect(() => {
    if (readCartCount(document.cookie) === count) return;
    document.cookie = cartCountCookieAssignment(count, window.location.protocol === "https:");
    notifyCartChanged();
  }, [count]);
  return null;
}
