import { cookies } from "next/headers";
import { CART_COUNT_COOKIE, CART_COUNT_COOKIE_OPTIONS, cartTotalQuantity } from "./cart-count";
import { getCurrentCart } from "./runtime-api";

/**
 * Leaves the header bubble's count in its cookie (see `cart-count.ts`). Lives here — not in a
 * `"use server"` module — because every export of such a module is a Server Action the browser
 * can call; this is a helper that only server actions use.
 */
export async function setCartCountCookie(count: number): Promise<void> {
  const jar = await cookies();
  jar.set(CART_COUNT_COOKIE, String(Math.max(0, Math.floor(count))), CART_COUNT_COOKIE_OPTIONS);
}

/** After a successful cart call: the cart's new total quantity, read off the API's cart body. A body with no readable lines leaves the cookie alone. */
export async function syncCartCountFrom(cartBody: unknown): Promise<void> {
  const total = cartTotalQuantity(cartBody);
  if (total !== null) await setCartCountCookie(total);
}

/**
 * The total quantity of the caller's CURRENT cart as the Runtime API sees it: 0 when there is none,
 * `null` when it cannot be read (an error, a timeout, an unreadable body) - then callers leave the
 * cookie alone rather than guess. This is the authoritative figure for the paths that change the
 * cart without returning it (wishlist move, recovery claim, checkout completion).
 */
export async function currentCartCount(sessionRef: string): Promise<number | null> {
  try {
    const response = await getCurrentCart(sessionRef);
    if (response.status < 200 || response.status >= 300 || response.body === null) return null;
    return response.body.cart === null ? 0 : cartTotalQuantity(response.body.cart);
  } catch {
    return null;
  }
}

/** Reads the current cart (see `currentCartCount`) and records its quantity in the cookie; returns it, or `null` when unreadable (cookie untouched). */
export async function syncCartCountFromCurrentCart(sessionRef: string): Promise<number | null> {
  const count = await currentCartCount(sessionRef);
  if (count !== null) await setCartCountCookie(count);
  return count;
}
