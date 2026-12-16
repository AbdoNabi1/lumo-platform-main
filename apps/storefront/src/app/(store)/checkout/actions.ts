"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import {
  CHECKOUT_SESSION_COOKIE,
  CHECKOUT_SESSION_COOKIE_OPTIONS,
  GUEST_SESSION_COOKIE,
} from "@/lib/cart";
import { isAttemptKey } from "@/lib/checkout-attempt-key";
import { CUSTOMER_SESSION_COOKIE } from "@/lib/customer-session";
import { readTrackingSnapshot } from "@/lib/tracking-snapshot";
import {
  applyCheckoutDiscountCode,
  completeCheckout as completeCheckoutApi,
  getCheckoutSession,
  getCurrentCart,
  initiateCheckoutPayment,
  loadCheckoutItems,
  recalculateCheckout as recalculateCheckoutApi,
  removeCheckoutDiscountCode,
  requestCheckoutShippingQuote,
  requestCheckoutTax,
  selectCheckoutPayment,
  selectCheckoutShipping,
  setCheckoutBillingAddress,
  setCheckoutContact,
  setCheckoutShippingAddress,
  startCheckout as startCheckoutApi,
  type CheckoutAddressInput,
  type ShippingQuoteSummary,
} from "@/lib/runtime-api";
import { currentCartCount } from "@/lib/cart-count-server";

/**
 * Guest Checkout Server Actions (Phase 2 — Public checkout). Every action is a Next.js Server
 * Action, exactly like `app/(store)/cart/actions.ts`: it runs on the server, so it is the only place the
 * guest session cookie is ever read, and the only place `morbeh_checkout_session` is ever written.
 * A Client Component calls these directly; it never sees or supplies a `sessionRef`.
 *
 * **Never mints a guest session here** (unlike `addToCart` in `app/(store)/cart/actions.ts`): a checkout
 * always begins from an existing cart, so a missing `GUEST_SESSION_COOKIE` is an ownership error,
 * not a reason to create one.
 */

/** One field the server refused on a 422 (`fields: [{ field, message }]`), message as the server wrote it. */
export interface CheckoutFieldError {
  readonly field: string;
  readonly message: string;
}

export interface StockIssue {
  readonly productId: string;
  readonly variantId: string | null;
  readonly title: string | null;
  readonly requested: number;
  readonly available: number;
}

export type CheckoutActionResult =
  | {
      readonly ok: true;
      readonly checkoutSessionId: string;
      /** Only `completeCheckout` sets it: the total quantity of the caller's CURRENT cart read right
       * after the order (0 when none is left; the shopper's own quantity after an invoice checkout,
       * which never touches their cart), or `null` when it could not be read. The header bubble shows it. */
      readonly cartCount?: number | null;
    }
  | {
      readonly ok: false;
      /** Wave 2a: on `"validation"`, the fields the server named (name, phone, line2, quantity), when it did. */
      readonly fields?: readonly CheckoutFieldError[];
      readonly lines?: readonly StockIssue[];
      /** `"ownership"`: no session cookie, or the Runtime API 404'd (stale/cross-session cookie).
       * `"validation"`: the Runtime API 422'd. `"unavailable"`: the Runtime API 409'd (the session
       * can no longer be modified). `"out-of-stock"` (Plan 2B-3): completion refused because a line
       * is not in stock in the chosen quantity. `"draft-locked"` (order operations Part 4): the
       * discount or shipping of an invoice checkout was fixed by the merchant (409 `DRAFT_LOCKED`).
       * `"discounts-changed"` (Discounts Part 3): completion refused because the discounts no longer
       * give the total the shopper reviewed; the session was revalidated, so the new total is on screen.
       * `"login-required"` (Wave 2a): the shop only takes orders from signed-in customers (403
       * `LOGIN_REQUIRED`).
       * `"network"`: unreachable or an unexpected status. */
      readonly reason:
        | "ownership"
        | "validation"
        | "unavailable"
        | "out-of-stock"
        | "cart-conflict"
        | "draft-locked"
        | "discounts-changed"
        | "login-required"
        | "network";
    };

/**
 * What `completeCheckout` answers: the usual outcomes, plus `"processing"` - the runtime is still
 * working on THIS attempt's key (the transport's in-flight conflict). That is not a refusal and not
 * a failure: the order may be placed any moment, so the caller keeps "Processing" and checks the
 * session (`checkCompletion`) instead of starting another attempt.
 */
export type CompleteCheckoutResult =
  CheckoutActionResult | { readonly ok: false; readonly reason: "processing" };

/**
 * Where an owned checkout stands after an ambiguous completion: `completed` once the order exists
 * (with the shopper's current cart count, like `completeCheckout` reports), otherwise still open.
 */
export type CompletionStatusResult =
  | { readonly ok: true; readonly completed: false }
  | { readonly ok: true; readonly completed: true; readonly cartCount: number | null }
  | { readonly ok: false; readonly reason: "ownership" | "validation" | "unavailable" | "network" };

/**
 * What happens after `applyDiscountCode`. `"rejected"` carries the runtime's stable reason token
 * (`minimum_not_met`, `expired`, …) for the caller to word; the other reasons are as in
 * `CheckoutActionResult`.
 */
export type DiscountCodeActionResult =
  | { readonly ok: true; readonly checkoutSessionId: string }
  | { readonly ok: false; readonly reason: "rejected"; readonly rejection: string }
  | { readonly ok: false; readonly reason: "ownership" | "validation" | "unavailable" | "network" };

/** What the applied discounts take off the items (`order`) and off the shipping, in minor units. */
export interface CheckoutDiscountFigures {
  readonly order: number;
  readonly shipping: number;
}

/**
 * What happens after `recalculate`. On success it carries the discount figures the runtime just
 * computed — `null` when the response did not say (an older API, an unreadable body) — so placing
 * the order can stop before completion when they differ from what the shopper reviewed.
 */
export type RecalculateActionResult =
  | {
      readonly ok: true;
      readonly checkoutSessionId: string;
      readonly discounts: CheckoutDiscountFigures | null;
    }
  | { readonly ok: false; readonly reason: "ownership" | "validation" | "unavailable" | "network" };

/**
 * `requestShippingQuote` is the one step that returns data the session DTO doesn't carry (the
 * available methods/rates to choose from) — every other action's caller already has what it needs
 * to render the next step once `ok` is true.
 */
export type ShippingQuoteActionResult =
  | {
      readonly ok: true;
      readonly checkoutSessionId: string;
      readonly quotes: readonly ShippingQuoteSummary[];
    }
  | { readonly ok: false; readonly reason: "ownership" | "validation" | "unavailable" | "network" };

/**
 * What happens after `initiatePayment`. The outcomes are explicit so the caller can never mistake
 * "nothing to redirect to" for "nothing to do": `"confirmation"` (an offline method — the order
 * stands and is paid out of band) or `"redirect"` (a hosted checkout the shopper MUST be sent to).
 * `"handoff"` is the failure where a redirect was required and could not be produced.
 */
export type PaymentInitiationResult =
  | { readonly ok: true; readonly next: "confirmation" }
  | { readonly ok: true; readonly next: "redirect"; readonly url: string }
  | {
      readonly ok: false;
      /** `"processing"`: the first call with this attempt key is still opening the payment. */
      readonly reason:
        "ownership" | "validation" | "unavailable" | "network" | "handoff" | "processing";
    };

/**
 * Providers with no hosted page and no client handle: the shopper pays offline. Everything NOT in
 * this set — including a provider this file has never heard of — must return a usable https handle
 * or the result is `"handoff"`, so a new hosted method can never silently fall through to
 * "confirmation" as if it were paid.
 */
const OFFLINE_PROVIDERS: ReadonlySet<string> = new Set(["cod"]);

function hostedCheckoutUrl(clientHandle: string | undefined): string | null {
  if (clientHandle === undefined) return null;
  try {
    const url = new URL(clientHandle);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function mapFailureStatus(status: number): "ownership" | "validation" | "unavailable" | "network" {
  if (status === 404) return "ownership";
  if (status === 422) return "validation";
  if (status === 409) return "unavailable";
  return "network";
}

/**
 * The transport's answer to a second request whose `Idempotency-Key` is still being worked on
 * (`packages/http/src/server.ts`: 409 `CONFLICT`, "A request with this Idempotency-Key is already in
 * flight"). Not an out-of-stock, a discount change or a locked draft: the first request is simply not
 * finished yet.
 */
function isIdempotencyInFlight(response: {
  readonly status: number;
  readonly body: unknown;
}): boolean {
  if (response.status !== 409 || typeof response.body !== "object" || response.body === null) {
    return false;
  }
  const { code, message } = response.body as {
    readonly code?: unknown;
    readonly message?: unknown;
  };
  return code === "CONFLICT" && typeof message === "string" && message.includes("Idempotency-Key");
}

function isOutOfStock(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const { message, code } = body as { readonly message?: unknown; readonly code?: unknown };
  return (
    code === "OUT_OF_STOCK" || (typeof message === "string" && message.startsWith("OUT_OF_STOCK:"))
  );
}

function isCartConflict(response: { readonly status: number; readonly body: unknown }): boolean {
  if (response.status !== 409 || typeof response.body !== "object" || response.body === null)
    return false;
  const { code } = response.body as { readonly code?: unknown };
  return code === "CART_NOT_ACTIVE" || code === "CART_CHANGED";
}

function stockIssues(body: unknown): readonly StockIssue[] | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { lines } = body as { readonly lines?: unknown };
  if (!Array.isArray(lines) || lines.length === 0) return undefined;
  const result: StockIssue[] = [];
  for (const entry of lines as readonly unknown[]) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
    const { productId, variantId, title, requested, available } = entry as Record<string, unknown>;
    if (
      typeof productId !== "string" ||
      productId.trim() === "" ||
      !(variantId === null || (typeof variantId === "string" && variantId.trim() !== "")) ||
      !(title === null || typeof title === "string") ||
      typeof requested !== "number" ||
      !Number.isSafeInteger(requested) ||
      typeof available !== "number" ||
      !Number.isSafeInteger(available) ||
      available < 0 ||
      available >= requested
    )
      return undefined;
    result.push({ productId, variantId, title, requested, available });
  }
  return result;
}

/** A 409 with the code Checkout gives a refusal to change what the merchant fixed on a draft order. */
function isDraftLocked(body: unknown): boolean {
  return (
    typeof body === "object" &&
    body !== null &&
    (body as { readonly code?: unknown }).code === "DRAFT_LOCKED"
  );
}

/** A 403 with the code the server gives a guest when the shop requires sign-in to check out. */
function isLoginRequired(response: { readonly status: number; readonly body: unknown }): boolean {
  return (
    response.status === 403 &&
    typeof response.body === "object" &&
    response.body !== null &&
    (response.body as { readonly code?: unknown }).code === "LOGIN_REQUIRED"
  );
}

/**
 * The `{ field, message }` pairs of a 422 envelope. Messages are the server's own words and are
 * only ever shown through the dictionary for the fields the form knows; anything else is dropped.
 */
function fieldErrors(body: unknown): readonly CheckoutFieldError[] {
  if (typeof body !== "object" || body === null) return [];
  const { fields } = body as { readonly fields?: unknown };
  if (!Array.isArray(fields)) return [];
  const found: CheckoutFieldError[] = [];
  for (const entry of fields as readonly unknown[]) {
    if (typeof entry !== "object" || entry === null) continue;
    const { field, message } = entry as { readonly field?: unknown; readonly message?: unknown };
    if (typeof field === "string" && field !== "" && typeof message === "string") {
      found.push({ field, message });
    }
  }
  return found;
}

/** The reason for a failed mutating call; only a 409 body is ever read (never echoed). */
function mutationFailure(response: {
  readonly status: number;
  readonly body: unknown;
}): "ownership" | "validation" | "unavailable" | "draft-locked" | "login-required" | "network" {
  if (response.status === 409 && isDraftLocked(response.body)) return "draft-locked";
  if (isLoginRequired(response)) return "login-required";
  return mapFailureStatus(response.status);
}

/** A failed call as the action reports it: the reason, plus the named fields of a 422 when there are any. */
function failure(response: {
  readonly status: number;
  readonly body: unknown;
}): Extract<CheckoutActionResult, { readonly ok: false }> {
  const reason = mutationFailure(response);
  if (reason === "validation") {
    const fields = fieldErrors(response.body);
    if (fields.length > 0) return { ok: false, reason, fields };
  }
  return { ok: false, reason };
}

/** The signed-in customer's session id (opaque, from the HttpOnly cookie), or `undefined` for a guest. */
async function customerSessionId(): Promise<string | undefined> {
  const jar = await cookies();
  const value = jar.get(CUSTOMER_SESSION_COOKIE)?.value;
  return value !== undefined && value.length > 0 ? value : undefined;
}

function isDiscountsChanged(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const { message } = body as { readonly message?: unknown };
  return typeof message === "string" && message.startsWith("DISCOUNTS_CHANGED:");
}

/** The reason token of a 422 about the `code` field, or `null` for any other envelope. */
function codeRejection(body: unknown): string | null {
  if (typeof body !== "object" || body === null) return null;
  const { fields } = body as { readonly fields?: unknown };
  if (!Array.isArray(fields)) return null;
  const first: unknown = fields[0];
  if (typeof first !== "object" || first === null) return null;
  const { field, message } = first as { readonly field?: unknown; readonly message?: unknown };
  return field === "code" && typeof message === "string" && message !== "" ? message : null;
}

/** The discount figures of a session DTO's totals, or `null` unless both are plain numbers. */
function discountFigures(body: unknown): CheckoutDiscountFigures | null {
  if (typeof body !== "object" || body === null) return null;
  const { totals } = body as { readonly totals?: unknown };
  if (typeof totals !== "object" || totals === null) return null;
  const { discountMinor, shippingDiscountMinor } = totals as {
    readonly discountMinor?: unknown;
    readonly shippingDiscountMinor?: unknown;
  };
  if (typeof discountMinor !== "number" || !Number.isFinite(discountMinor)) return null;
  if (typeof shippingDiscountMinor !== "number" || !Number.isFinite(shippingDiscountMinor)) {
    return null;
  }
  return { order: discountMinor, shipping: shippingDiscountMinor };
}

/** The existing guest session, if any — mirrors `existingSessionRef()` in `app/(store)/cart/actions.ts`. */
async function existingSessionRef(): Promise<string | undefined> {
  const jar = await cookies();
  return jar.get(GUEST_SESSION_COOKIE)?.value;
}

/**
 * Runs a mutating checkout call: resolves the guest session, returns `"ownership"` if there is
 * none, otherwise runs `call` and maps its status to a `CheckoutActionResult`. On success it
 * revalidates `/checkout` (Next then renders the page again inside this response, which costs
 * several runtime reads), unless `revalidate` is `false`: the preparation steps whose result the page
 * does not show (contact, billing address, payment choice, tax) leave the render to the step that
 * changes the totals the shopper sees (`recalculate`, the shipping address and method, a discount code).
 */
async function withSession(
  checkoutSessionId: string,
  call: (sessionRef: string) => Promise<{ readonly status: number; readonly body: unknown }>,
  options: { readonly revalidate?: boolean } = {},
): Promise<CheckoutActionResult> {
  const sessionRef = await existingSessionRef();
  if (sessionRef === undefined) return { ok: false, reason: "ownership" };

  const response = await call(sessionRef);
  if (response.status < 200 || response.status >= 300) return failure(response);
  if (options.revalidate !== false) revalidatePath("/checkout");
  return { ok: true, checkoutSessionId };
}

/**
 * Applies a discount code the shopper typed. Only the trimmed code is sent — never an amount — and
 * the runtime answers a code it will not take with a 422 whose first field error is the `code`
 * field and whose message is the reason token. A blank code is refused here, without a call.
 */
export async function applyDiscountCode(
  checkoutSessionId: string,
  code: string,
): Promise<DiscountCodeActionResult> {
  const sessionRef = await existingSessionRef();
  if (sessionRef === undefined) return { ok: false, reason: "ownership" };
  const trimmed = code.trim();
  if (trimmed === "") return { ok: false, reason: "validation" };

  const response = await applyCheckoutDiscountCode(checkoutSessionId, sessionRef, trimmed);
  if (response.status < 200 || response.status >= 300) {
    if (response.status === 422) {
      const rejection = codeRejection(response.body);
      if (rejection !== null) {
        // Re-entering a code the session already holds and that no longer applies makes the
        // runtime drop it, so the chips can be stale: refresh them along with the message.
        revalidatePath("/checkout");
        return { ok: false, reason: "rejected", rejection };
      }
    }
    return { ok: false, reason: mapFailureStatus(response.status) };
  }
  revalidatePath("/checkout");
  return { ok: true, checkoutSessionId };
}

export async function removeDiscountCode(
  checkoutSessionId: string,
  code: string,
): Promise<CheckoutActionResult> {
  return withSession(checkoutSessionId, (sessionRef) =>
    removeCheckoutDiscountCode(checkoutSessionId, sessionRef, code),
  );
}

/**
 * Starts a checkout session for the caller's own current cart and immediately loads its item
 * snapshot (`POST .../items`) — the stepper (`checkout-view.tsx`) begins at the shipping-address
 * step, so items must already be on the session by the time `/checkout` first renders, and
 * `startCheckout` is the only place both the new `checkoutSessionId` and the `cartId` are in scope
 * together. `cartId` comes from `/cart`, which already has it; the currency is re-read from the
 * current cart itself rather than trusted from a caller-supplied argument.
 */
export async function startCheckout(cartId: string): Promise<CheckoutActionResult> {
  const sessionRef = await existingSessionRef();
  if (sessionRef === undefined) return { ok: false, reason: "ownership" };

  const current = await getCurrentCart(sessionRef);
  if (
    current.status < 200 ||
    current.status >= 300 ||
    current.body === null ||
    typeof current.body !== "object" ||
    Array.isArray(current.body)
  ) {
    return { ok: false, reason: "network" };
  }
  const cart: unknown = current.body.cart;
  if (cart === null) return { ok: false, reason: "cart-conflict" };
  if (typeof cart !== "object" || cart === null || Array.isArray(cart)) {
    return { ok: false, reason: "network" };
  }
  const { id, currency } = cart as Record<string, unknown>;
  if (
    typeof id !== "string" ||
    id.trim() === "" ||
    typeof currency !== "string" ||
    currency.trim() === ""
  ) {
    return { ok: false, reason: "network" };
  }
  if (id !== cartId) return { ok: false, reason: "cart-conflict" };

  // Wave 2a: a shop that requires sign-in wants the customer's session on create (and on complete).
  const customerSession = await customerSessionId();
  const started =
    customerSession === undefined
      ? await startCheckoutApi(sessionRef, cartId, currency)
      : await startCheckoutApi(sessionRef, cartId, currency, customerSession);
  if (started.status < 200 || started.status >= 300 || started.body === null) {
    if (isCartConflict(started)) return { ok: false, reason: "cart-conflict" };
    return failure(started);
  }
  const checkoutSessionId = started.body.id;

  const withItems = await loadCheckoutItems(checkoutSessionId, sessionRef, cartId);
  if (withItems.status < 200 || withItems.status >= 300) {
    if (isCartConflict(withItems)) return { ok: false, reason: "cart-conflict" };
    return failure(withItems);
  }

  const jar = await cookies();
  jar.set(CHECKOUT_SESSION_COOKIE, checkoutSessionId, CHECKOUT_SESSION_COOKIE_OPTIONS);
  revalidatePath("/checkout");
  return { ok: true, checkoutSessionId };
}

/**
 * Records where a guest's receipt goes (WP-1, G-52). At completion the Runtime API resolves — finds
 * or creates — a guest customer from it, so the order has a customer to attach to. Like every
 * action here, the `sessionRef` is the server-held guest cookie, never a caller-supplied value; the
 * email itself proves nothing about identity and never signs anyone in.
 */
export async function setContactEmail(
  checkoutSessionId: string,
  email: string,
  marketingOptIn?: boolean,
): Promise<CheckoutActionResult> {
  // Wave 2a: the answer is sent only when the shop showed the box (the caller passes it then).
  return withSession(
    checkoutSessionId,
    (sessionRef) =>
      marketingOptIn === undefined
        ? setCheckoutContact(checkoutSessionId, sessionRef, email)
        : setCheckoutContact(checkoutSessionId, sessionRef, email, marketingOptIn),
    { revalidate: false },
  );
}

export async function setShippingAddress(
  checkoutSessionId: string,
  address: CheckoutAddressInput,
): Promise<CheckoutActionResult> {
  return withSession(checkoutSessionId, (sessionRef) =>
    setCheckoutShippingAddress(checkoutSessionId, sessionRef, address),
  );
}

export async function setBillingAddress(
  checkoutSessionId: string,
  address: CheckoutAddressInput,
): Promise<CheckoutActionResult> {
  return withSession(
    checkoutSessionId,
    (sessionRef) => setCheckoutBillingAddress(checkoutSessionId, sessionRef, address),
    { revalidate: false },
  );
}

export async function requestShippingQuote(
  checkoutSessionId: string,
): Promise<ShippingQuoteActionResult> {
  const sessionRef = await existingSessionRef();
  if (sessionRef === undefined) return { ok: false, reason: "ownership" };

  const response = await requestCheckoutShippingQuote(checkoutSessionId, sessionRef);
  if (response.status < 200 || response.status >= 300 || response.body === null) {
    return { ok: false, reason: mapFailureStatus(response.status) };
  }
  return { ok: true, checkoutSessionId, quotes: response.body.quotes };
}

export async function selectShipping(
  checkoutSessionId: string,
  method: string,
): Promise<CheckoutActionResult> {
  return withSession(checkoutSessionId, (sessionRef) =>
    selectCheckoutShipping(checkoutSessionId, sessionRef, method),
  );
}

export async function requestTax(checkoutSessionId: string): Promise<CheckoutActionResult> {
  return withSession(
    checkoutSessionId,
    (sessionRef) => requestCheckoutTax(checkoutSessionId, sessionRef),
    { revalidate: false },
  );
}

export async function selectPayment(
  checkoutSessionId: string,
  paymentMethodRef: string,
  provider: string,
): Promise<CheckoutActionResult> {
  return withSession(
    checkoutSessionId,
    (sessionRef) =>
      selectCheckoutPayment(checkoutSessionId, sessionRef, paymentMethodRef, provider),
    { revalidate: false },
  );
}

/**
 * Recalculates the totals. The runtime answers with the session, so the result also carries the
 * discount figures it just computed (see `RecalculateActionResult`); callers that only need
 * `ok`/`reason` can ignore them.
 */
export async function recalculate(checkoutSessionId: string): Promise<RecalculateActionResult> {
  const sessionRef = await existingSessionRef();
  if (sessionRef === undefined) return { ok: false, reason: "ownership" };

  const response = await recalculateCheckoutApi(checkoutSessionId, sessionRef);
  if (response.status < 200 || response.status >= 300) {
    return { ok: false, reason: mapFailureStatus(response.status) };
  }
  revalidatePath("/checkout");
  return { ok: true, checkoutSessionId, discounts: discountFigures(response.body) };
}

/**
 * Completes the checkout session. `attemptKey` is the client's ONE key for this completion attempt
 * (see `lib/checkout-attempt-key.ts`): validated here and sent as BOTH the `Idempotency-Key` header
 * and the body key, and the client sends the SAME one again for every retry after an ambiguous
 * outcome (timeout, in-flight answer). The transport (`packages/http/src/server.ts`) then replays the
 * finished answer or says "in flight" (`"processing"`), so a timed-out request that is still running
 * can never be joined by a second, independent order. Only a definitive refusal that needs the
 * checkout changed ends the attempt - the client then starts a new key. Ownership is still enforced
 * by the guest session on every call that is executed; the key proves nothing by itself.
 *
 * Leaves `CHECKOUT_SESSION_COOKIE` in place on success and nothing clears it: the thank-you page is
 * addressed by the session id in its URL (`/checkout/confirmation/<id>`) plus the guest cookie, so it
 * does not need the checkout cookie. The cookie has no `maxAge` and the next `startCheckout`
 * overwrites it. (A cookie write in a Server Action re-renders the current route.)
 */
export async function completeCheckout(
  checkoutSessionId: string,
  attemptKey: string,
): Promise<CompleteCheckoutResult> {
  const sessionRef = await existingSessionRef();
  if (sessionRef === undefined) return { ok: false, reason: "ownership" };
  if (!isAttemptKey(attemptKey)) return { ok: false, reason: "validation" };

  const idempotencyKey = attemptKey;
  const customerSession = await customerSessionId();
  // Tracking P2-D8: the attribution snapshot comes from the server-side cookie jar and request headers ONLY — this
  // action takes no tracking argument, so nothing a client sends can name the visitor or their click ids. A request
  // that carried nothing (or a failed read) completes exactly as before.
  const tracking = await readTrackingSnapshot();
  const response =
    tracking !== undefined
      ? await completeCheckoutApi(
          checkoutSessionId,
          sessionRef,
          idempotencyKey,
          customerSession,
          tracking,
        )
      : customerSession === undefined
        ? await completeCheckoutApi(checkoutSessionId, sessionRef, idempotencyKey)
        : await completeCheckoutApi(checkoutSessionId, sessionRef, idempotencyKey, customerSession);
  if (response.status < 200 || response.status >= 300) {
    // The first request with this key has not finished: wait for it, never start a second order.
    if (isIdempotencyInFlight(response)) return { ok: false, reason: "processing" };
    if (isCartConflict(response)) return { ok: false, reason: "cart-conflict" };
    // Plan 2B-3: the API refuses a completion whose stock is not there with a 409 whose message
    // starts `OUT_OF_STOCK:` — a different outcome from "the session can no longer be modified".
    if (response.status === 409 && isOutOfStock(response.body)) {
      const lines = stockIssues(response.body);
      return lines === undefined
        ? { ok: false, reason: "out-of-stock" }
        : { ok: false, reason: "out-of-stock", lines };
    }
    // Discounts Part 3: the discounts no longer give the total the shopper reviewed. The session's
    // totals changed, so refresh them before the caller shows the notice.
    if (response.status === 409 && isDiscountsChanged(response.body)) {
      revalidatePath("/checkout");
      return { ok: false, reason: "discounts-changed" };
    }
    return failure(response);
  }
  // Neither a `revalidatePath` nor a cookie write belongs here: both make Next render `/checkout`
  // again inside this action's response (a cookie mutation in an action counts as a revalidation),
  // which costs several runtime reads and flashes the "Pay now" retry panel (the session now has an
  // order) while `initiatePayment` is still running. The header bubble is set by the caller
  // (`checkout-view`, client side) instead, from `cartCount`: what the shopper's current cart holds
  // NOW, not an assumption that the order emptied it - an invoice checkout never touched their
  // cart, and a replayed completion must not zero an unrelated one. The 409 branch above keeps its
  // own revalidate: the totals really did change there.
  const cartCount = await currentCartCount(sessionRef);
  return { ok: true, checkoutSessionId, cartCount };
}

/**
 * Reads the owned checkout after a completion whose outcome the client does not know (a timeout, or
 * the "still processing" answer): `completed` once the session holds its order. A read only - it
 * mutates nothing, so polling it can never place or repeat anything. Ownership is the guest session,
 * as for every read of a checkout.
 */
export async function checkCompletion(checkoutSessionId: string): Promise<CompletionStatusResult> {
  const sessionRef = await existingSessionRef();
  if (sessionRef === undefined) return { ok: false, reason: "ownership" };

  const response = await getCheckoutSession(checkoutSessionId, sessionRef);
  if (response.status < 200 || response.status >= 300 || response.body === null) {
    return { ok: false, reason: mapFailureStatus(response.status) };
  }
  if (response.body.orderRef === null || response.body.orderRef === undefined) {
    return { ok: true, completed: false };
  }
  return { ok: true, completed: true, cartCount: await currentCartCount(sessionRef) };
}

/**
 * Opens the payment for the checkout `completeCheckout` just completed — it MUST run after it (the
 * API refuses an uncompleted session: `InitiatePayment` requires `orderRef`). Sends no provider:
 * the API reads the selection the shopper made off the session. Never re-completes the order, so a
 * failed initiation is retried by calling only this.
 *
 * `attemptKey` is the client's stable key for this checkout's payment (separate from the completion
 * key) and goes out as the `Idempotency-Key` header: a retry after a lost response REPLAYS the first
 * answer - the hosted `clientHandle` included, which a bare repeat call never returns - and a retry
 * while the first call is still opening the intent gets `"processing"`. Retrying never creates a
 * second payment.
 */
export async function initiatePayment(
  checkoutSessionId: string,
  attemptKey: string,
): Promise<PaymentInitiationResult> {
  const sessionRef = await existingSessionRef();
  if (sessionRef === undefined) return { ok: false, reason: "ownership" };
  if (!isAttemptKey(attemptKey)) return { ok: false, reason: "validation" };

  const response = await initiateCheckoutPayment(checkoutSessionId, sessionRef, attemptKey);
  if (isIdempotencyInFlight(response)) return { ok: false, reason: "processing" };
  if (response.status < 200 || response.status >= 300 || response.body === null) {
    return { ok: false, reason: mapFailureStatus(response.status) };
  }

  if (OFFLINE_PROVIDERS.has(response.body.provider)) return { ok: true, next: "confirmation" };
  const url = hostedCheckoutUrl(response.body.clientHandle);
  if (url === null) return { ok: false, reason: "handoff" };
  return { ok: true, next: "redirect", url };
}
