"use client";

import { useEffect } from "react";
import {
  cartCountCookieAssignment,
  notifyCartChanged,
  readCartCount,
  readCartWriteStamp,
} from "@/lib/cart-count";

/**
 * Self-heals the header bubble. The cart page has just read the real cart on the server; if the
 * `morbeh_cart_count` cookie disagrees (an order was placed in another tab, the cart expired, a
 * stale cookie) this writes the real total and tells the bubble. A Server Component cannot set a
 * cookie, hence this tiny Client Component. Renders nothing.
 *
 * It never writes a count older than the latest client write: `renderedStamp` is the cart write stamp
 * the page was rendered under, and a render below the cookie's stamp (a cached /cart restored by Back
 * after an add) is skipped; `CartFreshness` refreshes that page, and the fresh render syncs.
 */
export function CartCountSync({
  count,
  renderedStamp,
}: {
  readonly count: number;
  readonly renderedStamp?: number;
}) {
  useEffect(() => {
    if (renderedStamp !== undefined && renderedStamp < readCartWriteStamp(document.cookie)) return;
    if (readCartCount(document.cookie) === count) return;
    document.cookie = cartCountCookieAssignment(count, window.location.protocol === "https:");
    notifyCartChanged();
  }, [count, renderedStamp]);
  return null;
}
