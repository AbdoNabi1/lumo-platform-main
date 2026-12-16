"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { GUEST_SESSION_COOKIE, GUEST_SESSION_COOKIE_OPTIONS } from "@/lib/cart";
import { setCartCountCookie, syncCartCountFrom } from "@/lib/cart-count-server";
import { cartTotalQuantity } from "@/lib/cart-count";
import { currentOrNewSessionRef } from "@/lib/guest-session";
import {
  addCartItem,
  changeCartItemQuantity,
  clearCart as clearCartApi,
  createCart,
  type CurrentCartResponse,
  getCurrentCart,
  getPublicStore,
  removeCartItem,
} from "@/lib/runtime-api";

/**
 * Guest Cart mutations (Task 2/5/9 — Guest Cart Foundation). Every action is a Next.js Server
 * Action: it runs on the server, so it is the only place the guest session cookie is ever read or
 * written. A Client Component calls these directly; it never sees or supplies a `sessionRef` —
 * ownership is derived here, from the HttpOnly cookie, and passed to the Runtime API, exactly as
 * Task 6 requires ("the server derives ownership from the session cookie").
 *
 * After every successful mutation the header's cart bubble learns the cart's total quantity
 * (`morbeh_cart_count`, `lib/cart-count.ts`) without the cached shell ever reading the cart. The
 * actions that change the cart ON `/cart` (quantity, remove, clear) write that cookie on the server:
 * the cookie write makes Next render `/cart` again inside the same response, which is the refresh they
 * need. `addToCart` runs on pages that must NOT be rendered again (a product page, a grid), so it
 * returns the count instead and the browser writes the cookie (`setCartCountClient`).
 */

export type CartActionResult =
  | {
      readonly ok: true;
      /** The cart's new total quantity, for the browser to record; `null` when the answer had no readable lines. Only `addToCart` sets it. */
      readonly cartCount?: number | null;
    }
  | {
      readonly ok: false;
      /** Wave 2a: with `"limit"`, the server's own sentence ("You can add up to 3 of this item"). */
      readonly message?: string;
      readonly available?: number;
      readonly inCart?: number;
      /** `"limit"` (Wave 2a): the shop caps one cart line and this quantity is above it (422 field `quantity`).
       * `"unavailable"`: the product is not for sale (the server could not resolve a price). `"choose-variant"`
       * (Plan 2A): the product has several variants and none was named (API `VARIANT_REQUIRED`).
       * `"ownership"`: the
       * Runtime API 404'd — a stale/cleared session cookie no longer matches any cart it can
       * resolve. `"network"`: the Runtime API is unreachable or returned an unexpected status. */
      readonly reason: "unavailable" | "choose-variant" | "ownership" | "network" | "limit";
    };

/**
 * The server's refusal of a cart line above the shop's add-to-cart limit: a 422 whose field error
 * names `quantity` (`apps/admin/src/http/public-cart-routes.ts`). Returns its message, else `null`.
 */
function limitResult(body: unknown): Extract<CartActionResult, { ok: false }> | null {
  if (typeof body !== "object" || body === null) return null;
  const { fields } = body as { readonly fields?: unknown };
  if (!Array.isArray(fields)) return null;
  for (const entry of fields as readonly unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const { field, message, code, available, inCart } = entry as Record<string, unknown>;
    if (field !== "quantity") continue;
    if (code === "INSUFFICIENT_STOCK") {
      if (
        typeof message === "string" &&
        message !== "" &&
        typeof available === "number" &&
        Number.isSafeInteger(available) &&
        available >= 0 &&
        typeof inCart === "number" &&
        Number.isSafeInteger(inCart) &&
        inCart >= 0
      ) {
        return { ok: false, reason: "limit", message, available, inCart };
      }
      return { ok: false, reason: "limit" };
    }
    if (typeof message === "string" && message !== "")
      return { ok: false, reason: "limit", message };
  }
  return null;
}

/** Starts a new guest session: a fresh opaque id in the cookie. The old session's cart is left behind. */
async function replaceSessionRef(): Promise<string> {
  const jar = await cookies();
  const sessionRef = crypto.randomUUID();
  jar.set(GUEST_SESSION_COOKIE, sessionRef, GUEST_SESSION_COOKIE_OPTIONS);
  return sessionRef;
}

/** What `getCurrentCart` answers for a session that has never shopped. */
const NO_CURRENT_CART: { readonly status: number; readonly body: CurrentCartResponse | null } = {
  status: 200,
  body: { cart: null },
};

/** The existing guest session, if any — mutations on an already-rendered cart must never mint a new session out from under it. */
async function existingSessionRef(): Promise<string | undefined> {
  const jar = await cookies();
  return jar.get(GUEST_SESSION_COOKIE)?.value;
}

/** The Runtime API answers a multi-variant add with no variant as 422 with code VARIANT_REQUIRED. */
function isVariantRequired(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { code?: unknown }).code === "VARIANT_REQUIRED"
  );
}

/**
 * Adds one product to the caller's guest cart, creating the session/cart if this is their first
 * add (Task 9's flow: session → cart-if-necessary → item added → cookie persists → `/cart` shows
 * it).
 *
 * Plan 3C: a new cart is opened in the STORE currency (`GET /public/store`), never one the browser
 * names or one inferred from the product. A cart left over in another currency (the merchant changed
 * the store currency) is replaced by a fresh cart on a new session. The currency is never a price.
 * Plan 2C-1: the Pricing screen is not consulted here. The H-01 rule stands:
 * no price is sent to the Cart API, which resolves it server-side from the Catalog variant and
 * rejects any request that tries to supply one. A product the server will not sell answers 422,
 * which surfaces here as `"unavailable"`.
 */
export async function addToCart(
  productId: string,
  quantity: number,
  variantId: string | undefined,
  // Kept so every caller still compiles: the stock snapshot that used to be sent is gone (see below).
  _sellableWhenOutOfStock = false,
): Promise<CartActionResult> {
  // The store (currency) and the caller's current cart do not depend on each other: ask together.
  // A caller with no session yet has no cart, so there is nothing to look up (and no session is
  // minted until the store has answered).
  const existing = await existingSessionRef();
  const hasSession = existing !== undefined && existing.length > 0;
  const [store, current] = await Promise.all([
    getPublicStore(),
    hasSession ? getCurrentCart(existing) : Promise.resolve(NO_CURRENT_CART),
  ]);
  if (store === null) return { ok: false, reason: "network" };

  let sessionRef = hasSession ? existing : await currentOrNewSessionRef();
  if (current.status < 200 || current.status >= 300 || current.body === null) {
    return { ok: false, reason: "network" };
  }

  // No stock snapshot is sent any more: the add API only stored that hint (never validated against
  // it, nothing reads it back), and loading the whole stock list for it cost a runtime round trip on
  // every add. Out of stock is still refused where it always was: the page disables the button, and
  // completing the checkout answers OUT_OF_STOCK.
  let cartId = current.body.cart?.id;
  if (cartId !== undefined && current.body.cart?.currency !== store.currency) {
    sessionRef = await replaceSessionRef();
    cartId = undefined;
  }
  if (cartId === undefined) {
    const created = await createCart(sessionRef, store.currency);
    if (created.status < 200 || created.status >= 300 || created.body === null) {
      return { ok: false, reason: "network" };
    }
    cartId = created.body.id;
  }

  const added = await addCartItem(cartId, {
    sessionRef,
    productId,
    ...(variantId === undefined ? {} : { variantId }),
    quantity,
  });
  if (added.status === 404) return { ok: false, reason: "ownership" };
  if (added.status === 422 && isVariantRequired(added.body)) {
    return { ok: false, reason: "choose-variant" };
  }
  // Wave 2a: the shop's add-to-cart limit is a 422 naming `quantity`, which is not "unavailable".
  if (added.status === 422) {
    const refusal = limitResult(added.body);
    if (refusal !== null) return refusal;
  }
  // Any other 422 is the server refusing to sell this product (draft, archived, unknown variant).
  if (added.status === 422) return { ok: false, reason: "unavailable" };
  if (added.status < 200 || added.status >= 300) return { ok: false, reason: "network" };

  // No `revalidatePath` and no cookie write here: either would make Next render the product page
  // (or grid) again inside this response. `/cart` reads the cart with no-store on every visit.
  return { ok: true, cartCount: cartTotalQuantity(added.body) };
}

export async function changeQuantity(
  cartId: string,
  productId: string,
  quantity: number,
  variantId?: string,
): Promise<CartActionResult> {
  const sessionRef = await existingSessionRef();
  if (sessionRef === undefined) return { ok: false, reason: "ownership" };

  const result = await changeCartItemQuantity(cartId, sessionRef, productId, quantity, variantId);
  if (result.status === 404) return { ok: false, reason: "ownership" };
  const refusal = result.status === 422 ? limitResult(result.body) : null;
  if (refusal !== null) return refusal;
  if (result.status < 200 || result.status >= 300) return { ok: false, reason: "network" };

  await syncCartCountFrom(result.body);
  revalidatePath("/cart");
  return { ok: true };
}

export async function removeItem(
  cartId: string,
  productId: string,
  variantId?: string,
): Promise<CartActionResult> {
  const sessionRef = await existingSessionRef();
  if (sessionRef === undefined) return { ok: false, reason: "ownership" };

  const result = await removeCartItem(cartId, sessionRef, productId, variantId);
  if (result.status === 404) return { ok: false, reason: "ownership" };
  if (result.status < 200 || result.status >= 300) return { ok: false, reason: "network" };

  await syncCartCountFrom(result.body);
  revalidatePath("/cart");
  return { ok: true };
}

export async function clearCart(cartId: string): Promise<CartActionResult> {
  const sessionRef = await existingSessionRef();
  if (sessionRef === undefined) return { ok: false, reason: "ownership" };

  const result = await clearCartApi(cartId, sessionRef);
  if (result.status === 404) return { ok: false, reason: "ownership" };
  if (result.status < 200 || result.status >= 300) return { ok: false, reason: "network" };

  // A cleared cart is empty whatever the body says.
  await setCartCountCookie(0);
  revalidatePath("/cart");
  return { ok: true };
}
