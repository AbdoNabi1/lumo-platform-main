import { cookies } from "next/headers";
import { CART_COUNT_COOKIE, CART_COUNT_COOKIE_OPTIONS, cartTotalQuantity } from "./cart-count";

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
