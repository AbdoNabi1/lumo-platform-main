/**
 * The header cart bubble's item count. Pure data and string work, safe to import from a client
 * component (no `next/*`, no server env).
 *
 * The header is a Server Component inside a cached shell rendered for every visitor, so the count
 * can never be read there. Instead the cart Server Actions leave a small first-party cookie holding
 * the cart's total quantity, and a tiny client component in the header reads it. The cookie is a
 * display hint only: it is NOT HttpOnly (script must read it), carries no id and no price, and
 * proves nothing about ownership — the HttpOnly guest session cookie still does that. A stale value
 * heals the next time the cart page renders (`CartCountSync`).
 */

/** Total quantity across the cart's lines, as an integer. */
export const CART_COUNT_COOKIE = "morbeh_cart_count";

/** Dispatched on `window` after a cart action succeeds; the header bubble re-reads the cookie. */
export const CART_COUNT_EVENT = "morbeh:cart-count";

/**
 * The cart write stamp: a number every client-side cart write raises (`markCartWritten`), kept in a
 * cookie next to the count so the cart page's server render can echo it. A /cart render carrying a stamp
 * lower than the cookie's was made before a later write (Next's client Router Cache can hand one back on
 * Back after an add that no longer re-renders pages): it is stale, must not be trusted and must not
 * overwrite a newer count. Not HttpOnly (script writes it), no id, no price, nothing to prove.
 */
export const CART_WRITE_STAMP_COOKIE = "morbeh_cart_stamp";

/** Same lifetime as the guest cart cookie (`GUEST_SESSION_COOKIE_OPTIONS`): 30 days. */
export const CART_COUNT_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

/** The most the bubble ever draws; above it reads "99+". */
export const CART_COUNT_DISPLAY_CAP = 99;

/** Server-side cookie options: readable by script on purpose, otherwise as the guest session cookie. */
export const CART_COUNT_COOKIE_OPTIONS = {
  path: "/",
  httpOnly: false,
  secure: process.env.NODE_ENV === "production",
  sameSite: "lax" as const,
  maxAge: CART_COUNT_MAX_AGE_SECONDS,
};

/** A count is a whole number of at most 6 digits; anything else (tampered, garbled) reads as 0. */
export function parseCartCount(raw: string | null | undefined): number {
  if (raw === undefined || raw === null || !/^\d{1,6}$/.test(raw)) return 0;
  return Number(raw);
}

/**
 * Total quantity of the lines in a Cart API response (`CartSummary`), or `null` when the body does
 * not carry a readable `items` list — in which case the caller leaves the cookie alone rather than
 * guessing.
 */
export function cartTotalQuantity(body: unknown): number | null {
  if (typeof body !== "object" || body === null) return null;
  const { items } = body as { readonly items?: unknown };
  if (!Array.isArray(items)) return null;
  let total = 0;
  for (const item of items as readonly unknown[]) {
    if (typeof item !== "object" || item === null) return null;
    const { quantity } = item as { readonly quantity?: unknown };
    if (typeof quantity !== "number" || !Number.isFinite(quantity) || quantity < 0) return null;
    total += Math.floor(quantity);
  }
  return total;
}

/** The count in a `Cookie` header / `document.cookie` string; 0 when absent or unreadable. */
export function readCartCount(cookieString: string): number {
  for (const part of cookieString.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${CART_COUNT_COOKIE}=`)) {
      return parseCartCount(trimmed.slice(CART_COUNT_COOKIE.length + 1));
    }
  }
  return 0;
}

/** A stamp is a whole number of at most 16 digits (a millisecond clock fits); anything else reads as 0. */
export function parseCartWriteStamp(raw: string | null | undefined): number {
  if (raw === undefined || raw === null || !/^\d{1,16}$/.test(raw)) return 0;
  return Number(raw);
}

/** The stamp in a `Cookie` header / `document.cookie` string; 0 when absent or unreadable. */
export function readCartWriteStamp(cookieString: string): number {
  for (const part of cookieString.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(`${CART_WRITE_STAMP_COOKIE}=`)) {
      return parseCartWriteStamp(trimmed.slice(CART_WRITE_STAMP_COOKIE.length + 1));
    }
  }
  return 0;
}

/** The `document.cookie` assignment that records the stamp: the count cookie's attributes. */
export function cartWriteStampCookieAssignment(stamp: number, secure: boolean): string {
  return `${CART_WRITE_STAMP_COOKIE}=${stamp}; Max-Age=${CART_COUNT_MAX_AGE_SECONDS}; Path=/; SameSite=Lax${
    secure ? "; Secure" : ""
  }`;
}

/** The `document.cookie` assignment that records the count: 30 days, `SameSite=Lax`, path `/`, `Secure` in production. */
export function cartCountCookieAssignment(count: number, secure: boolean): string {
  const safe = Number.isFinite(count) && count > 0 ? Math.min(Math.floor(count), 999_999) : 0;
  return `${CART_COUNT_COOKIE}=${safe}; Max-Age=${CART_COUNT_MAX_AGE_SECONDS}; Path=/; SameSite=Lax${
    secure ? "; Secure" : ""
  }`;
}

/** What the bubble draws: the number, or "99+" above the cap. Digits follow the locale. */
export function bubbleText(count: number, format: (value: number) => string): string {
  return count > CART_COUNT_DISPLAY_CAP ? `${format(CART_COUNT_DISPLAY_CAP)}+` : format(count);
}

/** Client: tells the header bubble the cookie changed (a cart Server Action just succeeded). */
export function notifyCartChanged(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new Event(CART_COUNT_EVENT));
}

/**
 * Client: records the count a Server Action reported from the authoritative current cart (0 once an
 * order took the cart's lines; the shopper's own quantity after an invoice checkout) and tells the
 * bubble. Done in the browser because a server-side cookie write inside the completing Server
 * Action would make Next render `/checkout` again before the shopper reaches the thank-you page.
 */
export function setCartCountClient(count: number): void {
  if (typeof document === "undefined") return;
  markCartWritten();
  document.cookie = cartCountCookieAssignment(count, window.location.protocol === "https:");
  notifyCartChanged();
}

/**
 * Client: records that this browser just wrote to the cart (an add, a quantity change, a removal, a
 * clear, a completed order) by raising the write stamp, and returns it. Strictly increasing: never
 * below the cookie's current value (another tab, a clock that went back) and never equal to it.
 */
export function markCartWritten(): number {
  if (typeof document === "undefined") return 0;
  const stamp = Math.max(readCartWriteStamp(document.cookie) + 1, Date.now());
  document.cookie = cartWriteStampCookieAssignment(stamp, window.location.protocol === "https:");
  return stamp;
}
