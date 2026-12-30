import { z } from "zod";
import { defineRoute, type RouteDefinition } from "@platform/http";
import type { Cart } from "@platform/cart";
import {
  CheckoutSession,
  DRAFT_LOCKED,
  cartLineLimitIssue,
  type CheckoutAddress,
  type CheckoutController,
  type DiscountCodeOutput,
} from "@platform/checkout";
import {
  BusinessRuleError,
  NotFoundError,
  ValidationError,
  toErrorEnvelope,
} from "@platform/utils";
import type { WiredAdmin } from "../composition";
import type { AdminResponse } from "../interfaces/admin-response";
import { loginRequirement, readCheckoutSettings } from "./checkout-settings-guard";
import { withConflictCode } from "./draft-order-pricing";
import { withLineImagesOnReads } from "./product-images";
import { resolveCustomerSessionId } from "./public-auth-routes";
import { resolveSessionRef } from "./public-cart-routes";
import {
  checkoutTrackingBody,
  recordCheckoutSnapshot,
  type CheckoutSnapshotRecorder,
} from "./public-checkout-tracking";

const checkoutSessionIdParams = z.object({ checkoutSessionId: z.string().min(1) });
/** Same H-05 rationale as `public-cart-routes.ts`'s identical field — see its doc comment. */
const sessionRefQuery = z.object({ sessionRef: z.string().min(1).optional() });

/** `customerRef` is deliberately NOT accepted — a guest checkout has none, and accepting one here would let a caller attach their session to another person's customer record. */
const startCheckoutBody = z
  .object({
    sessionRef: z.string().min(1),
    cartRef: z.string().min(1),
    currency: z.string().length(3),
  })
  .strict();
/**
 * Mirrors `checkout-routes.ts`'s Phase 17.2 fix: the caller supplies only `cartId`, never line
 * items or prices. The handler re-derives `items` from that Cart's own stored lines, the same way
 * the admin route does.
 */
const itemsBody = z.object({ sessionRef: z.string().min(1), cartId: z.string().min(1) }).strict();
const addressBody = z.object({
  sessionRef: z.string().min(1),
  /** Plan 3A: who receives the order; the domain trims, bounds and normalizes them. */
  name: z.string().max(120).optional(),
  phone: z.string().max(32).optional(),
  line1: z.string().min(1),
  line2: z.string().optional(),
  city: z.string().min(1),
  postalCode: z.string().max(32).optional(),
  country: z.string().min(1),
  /** Plan 3C: the governorate / region / emirate (ISO 3166-2, for example `EG-C`); the domain checks it against the country. */
  province: z.string().max(10).optional(),
});
/**
 * WP-1 (G-52): the guest's contact email. `.strict()` for the same reason `startCheckoutBody` is —
 * a body carrying `customerRef` (or anything else) is a spoof attempt, not a typo. The email only
 * ever feeds Identity's find-or-create at completion; it never confers access to a customer.
 */
const contactBody = z
  .object({
    sessionRef: z.string().min(1),
    email: z.string().min(1),
    /** Wave 2a: the marketing box. Kept only while the shop shows the prompt; otherwise ignored. */
    marketingOptIn: z.boolean().optional(),
  })
  .strict();
/** Mirrors `checkout-routes.ts`'s Phase A.1 F-01 fix: the caller supplies only `method`, never a rate — `SelectShipping` re-derives the authoritative rate itself. */
const shippingSelectionBody = z
  .object({ sessionRef: z.string().min(1), method: z.string().min(1) })
  .strict();
const paymentSelectionBody = z.object({
  sessionRef: z.string().min(1),
  paymentMethodRef: z.string().min(1),
  provider: z.string().min(1),
});
const sessionRefOnlyBody = z.object({ sessionRef: z.string().min(1) });
/**
 * WP-13: `.strict()` on purpose. Initiating payment takes NO payment method — it reads the one the
 * shopper already selected on the session (`payment-selection`, validated against what the merchant
 * offers). A body carrying `provider` (or an amount) is rejected outright, so there is no second
 * place a method — or a price — could be supplied at the moment money is about to move.
 */
const initiatePaymentBody = z.object({ sessionRef: z.string().min(1) }).strict();
/**
 * Phase 2: a code the shopper typed — never an amount. Normalised by Checkout, so it may be longer here than the 32
 * characters of a stored code: every Arabic letter can carry two marks. The code in the path is the stored one.
 */
const discountCodeBody = z
  .object({ sessionRef: z.string().min(1), code: z.string().trim().min(1).max(128) })
  .strict();
const discountCodeParams = z.object({
  checkoutSessionId: z.string().min(1),
  code: z.string().min(1).max(64),
});
/** See the C-2 note on `completeBody` in `checkout-routes.ts` — the same field, same caveat. */
const completeBody = z.object({
  sessionRef: z.string().min(1),
  idempotencyKey: z.string().min(1),
  /**
   * Tracking P2-D8: what the visitor's browser carried (attribution snapshot). OPTIONAL — a body without it
   * completes exactly as before — and strict with size caps inside (`public-checkout-tracking.ts`).
   */
  tracking: checkoutTrackingBody.optional(),
});

/**
 * The public, unauthenticated Checkout surface (Phase 2 — Public checkout). Mounted the same way
 * `public-cart-routes.ts` is: `public: true` so the pipeline skips authentication and the
 * permission guard, `admin.publicReads.checkout` (the raw, unguarded `CheckoutController` — see its
 * doc comment in `composition.ts`) rather than the guarded `CheckoutAdminController`, which requires
 * an admin `Principal` a shopper will never have.
 *
 * **Ownership model** (identical to `public-cart-routes.ts`, reused verbatim): `sessionRef` is the
 * caller's sole proof of ownership, minted server-side by Next.js and carried in the `x-cart-session`
 * header (never a querystring — H-05) on reads and in the body on writes. Every route below except
 * `POST /public/checkouts` calls {@link requireOwnedSession} first, and a session owned by another
 * `sessionRef` resolves to the SAME 404 an unknown id would — this surface never reveals whether a
 * session exists to a caller who cannot prove they own it.
 *
 * **Exposed surface** — the guest-completable routes below (`/contact` is WP-1 / G-52; `/payment` and `GET /public/payment-methods` are WP-13). Deliberately NOT exposed here,
 * left admin-only (`checkout-routes.ts`):
 * - `validate` / `promotion` — reachable through `recalculate` for the guest flow; a guest never
 *   needs to call them directly.
 * - `lock` / `expire` / `fail` — operator/saga actions, not something a shopper triggers.
 * - `order-draft` — exposes internal order construction; a guest never needs to see it (the
 *   confirmation screen renders from the checkout session DTO's `orderRef`/`totals` instead).
 *
 * Do not "complete" this set by adding any of the above without re-reading this reasoning.
 *
 * **Prices, rates, and amounts are never accepted from the caller** — `items` is re-derived from the
 * caller's own cart (mirroring `checkout-routes.ts`'s Phase 17.2 fix) and shipping rates are
 * re-derived from `ShippingCalculationPort` (mirroring its Phase A.1 F-01 fix). See each body
 * schema's own comment.
 *
 * Domain aggregates are never put on the wire (same rule as `public-catalog-routes.ts`/
 * `public-cart-routes.ts`) — `CheckoutSession` is projected to `PublicCheckoutSessionDto` below
 * before it reaches any handler's return value. `sessionRef` is never included in the DTO — echoing
 * the ownership secret back defeats its purpose.
 */

export interface PublicAddressDto {
  readonly name: string | null;
  readonly phone: string | null;
  readonly line1: string;
  readonly line2?: string;
  readonly city: string;
  readonly postalCode: string;
  readonly country: string;
  /** Plan 3C: ISO 3166-2, or null for a country without province data. */
  readonly province: string | null;
}

export interface PublicCheckoutSessionDto {
  readonly id: string;
  readonly status: string;
  readonly currency: string;
  readonly items: readonly {
    readonly productId: string;
    /** Plan 2A: the variant sold, with its snapshot; all null on a line added before variants. */
    readonly variantId: string | null;
    readonly sku: string | null;
    readonly title: string | null;
    readonly variantTitle: string | null;
    readonly quantity: number;
    readonly unitPriceAmountMinor: number;
    /** Plan 2C-3: the line's picture, or null for the placeholder. Filled in by `withLineImagesOnReads` (GET responses only; `null` on a mutation answer). */
    readonly imageUrl: string | null;
  }[];
  readonly totals: {
    readonly subtotalMinor: number;
    readonly shippingMinor: number;
    readonly taxMinor: number;
    readonly grandTotalMinor: number;
    /** Plan 3C: true when `taxMinor` is already inside the prices ("Including … in taxes"), not added to the total. */
    readonly taxIncluded: boolean;
    /** Plan 3C: the chosen shipping rate's name as the shopper saw it, or null. */
    readonly shippingName: string | null;
    readonly discountMinor: number;
    readonly shippingDiscountMinor: number;
  } | null;
  readonly shippingAddress: PublicAddressDto | null;
  readonly billingAddress: PublicAddressDto | null;
  readonly selectedShippingMethod: string | null;
  /** The payment method the shopper selected ("stripe" | "paymob" | "cod"), or null before they choose. */
  readonly selectedPaymentMethod: string | null;
  readonly paymentInitiated?: boolean;
  /** The caller's own receipt address (WP-1) — visible only to the session's owner, same as the addresses. */
  readonly contactEmail: string | null;
  readonly orderRef: string | null;
  /**
   * The placed order's number as the shopper sees it ("1001", shown as "#1001"), or null before an
   * order exists. Filled in ONLY by the routes that already proved ownership (GET and complete), via
   * the narrow `publicReads.orderNumberOf` closure — never the order itself.
   */
  readonly orderNumber: string | null;
  /** Part 4: set when this checkout pays a merchant's draft order ("Invoice #D3"); its discount and shipping are fixed. */
  readonly draftInvoice: { readonly draftNumber: string } | null;
  /** Phase 2: the codes the shopper entered and what was taken off — titles and amounts only. */
  readonly discount: {
    readonly codes: readonly {
      readonly code: string;
      readonly applicable: boolean;
      readonly reason: string | null;
    }[];
    readonly applied: readonly {
      readonly title: string;
      readonly code: string | null;
      readonly discountClass: string;
      readonly amountMinor: number;
    }[];
  };
}

function toAddressDto(address: CheckoutAddress): PublicAddressDto {
  return {
    name: address.name ?? null,
    phone: address.phone ?? null,
    line1: address.line1,
    line2: address.line2,
    city: address.city,
    postalCode: address.postalCode,
    country: address.country,
    province: address.province ?? null,
  };
}

/** Projects a `CheckoutSession` aggregate to its public, fully-primitive wire shape — no `sessionRef`, no `props`/`_id`/`_domainEvents`/`_version`. */
function toPublicCheckoutSessionDto(
  session: CheckoutSession,
  orderNumber: string | null = null,
): PublicCheckoutSessionDto {
  return {
    id: session.id.toString(),
    status: session.state.value,
    currency: session.currency,
    items: session.items.map((item) => ({
      productId: item.productRef,
      variantId: item.variantRef ?? null,
      sku: item.sku ?? null,
      title: item.title ?? null,
      variantTitle: item.variantTitle ?? null,
      quantity: item.quantity,
      unitPriceAmountMinor: item.unitPriceAmountMinor,
      imageUrl: null,
    })),
    totals:
      session.totals === undefined
        ? null
        : {
            subtotalMinor: session.totals.subtotalMinor,
            shippingMinor: session.totals.shippingMinor,
            taxMinor: session.totals.taxMinor,
            grandTotalMinor: session.totals.totalMinor,
            taxIncluded: session.totals.taxIncluded,
            shippingName: session.totals.shippingName ?? null,
            discountMinor: session.totals.discountMinor,
            shippingDiscountMinor: session.totals.shippingDiscountMinor,
          },
    shippingAddress:
      session.shippingAddress === undefined ? null : toAddressDto(session.shippingAddress),
    billingAddress:
      session.billingAddress === undefined ? null : toAddressDto(session.billingAddress),
    selectedShippingMethod: session.shippingSelection?.method ?? null,
    selectedPaymentMethod: session.paymentSelection?.provider ?? null,
    contactEmail: session.contactEmail?.value ?? null,
    orderRef: session.orderRef,
    orderNumber,
    draftInvoice:
      session.draftTerms === undefined ? null : { draftNumber: session.draftTerms.draftNumber },
    // Phase 2: the codes the shopper entered with whether each applies, and what was taken off —
    // titles and amounts only, never promotion internals.
    discount: {
      codes: session.discountCodes.map((code) => {
        const status = session.discountSnapshot?.codeStatuses.find((s) => s.code === code);
        return { code, applicable: status?.applicable === true, reason: status?.reason ?? null };
      }),
      applied: (session.discountSnapshot?.applied ?? []).map((a) => ({
        title: a.title,
        code: a.code ?? null,
        discountClass: a.discountClass,
        amountMinor: a.amountMinor,
      })),
    },
  };
}

/** The identical envelope every unknown/cross-owned checkout id resolves to — see the file header's ownership model. */
function notFoundResponse(): AdminResponse {
  return { status: 404, body: toErrorEnvelope(new NotFoundError("Checkout session not found")) };
}

/**
 * SF-1 (A1): the caller's OWN cart is no longer active (it was already ordered). Only ever answered
 * after the cart was proved to be the caller's, so a stranger can never reach it. The same envelope
 * the guest `/complete` gives when the bound cart went inactive (`withConflictCode` adds the code).
 */
function cartNotActiveResponse(): AdminResponse {
  return withConflictCode({
    status: 409,
    body: toErrorEnvelope(new BusinessRuleError("CART_NOT_ACTIVE: Cart is not active")),
  });
}

/**
 * SF-1 (A1): loads the cart a checkout is bound to, in the context tenant, and answers whether it is
 * the caller's own ACTIVE cart. Ownership (`cart.sessionRef === sessionRef`) is decided BEFORE the
 * status is looked at, so a missing cart, another tenant's, another session's (active or not) all
 * give the identical checkout 404 and never reveal that a cart exists. Only an owned cart that is no
 * longer active gives the 409. An infrastructure failure is not caught here: it propagates.
 */
async function requireBoundCart(
  admin: WiredAdmin,
  tenantId: string,
  cartId: string,
  sessionRef: string,
): Promise<
  | { readonly ok: true; readonly cart: Cart }
  | { readonly ok: false; readonly response: AdminResponse }
> {
  const found = await admin.publicReads.cart.get({ tenantId, cartId });
  if (found.status === 404) return { ok: false, response: notFoundResponse() };
  if (found.status !== 200) throw new Error(`Cart not readable (status ${found.status})`);
  const cart = found.body as Cart;
  if (cart.sessionRef !== sessionRef) return { ok: false, response: notFoundResponse() };
  if (cart.status !== "active") return { ok: false, response: cartNotActiveResponse() };
  return { ok: true, cart };
}

/** Part 4 (spec §4.4): what the merchant fixed on a draft order's checkout cannot be changed here. */
export function draftLockedResponse(): AdminResponse {
  return {
    status: 409,
    body: {
      ...toErrorEnvelope(
        new BusinessRuleError(`${DRAFT_LOCKED}: the merchant fixed this on the draft order`),
      ),
      code: DRAFT_LOCKED,
    },
  };
}

/**
 * Part 4: the domain's own `DRAFT_LOCKED:` refusal (a 409 business rule) answers with the same
 * `{ code: "DRAFT_LOCKED" }` as the route's check, so the storefront reads one code either way. A
 * backstop: the routes refuse a draft session before calling Checkout. Exported for its unit test.
 */
export function withDraftLockedCode(response: AdminResponse): AdminResponse {
  const message = (response.body as { message?: unknown } | null)?.message;
  return response.status === 409 &&
    typeof message === "string" &&
    message.startsWith(`${DRAFT_LOCKED}:`)
    ? draftLockedResponse()
    : response;
}

/** Projects a single-session (non-paginated) controller response through `toDto`, same non-2xx passthrough rule as `public-cart-routes.ts`'s `mapItem`. */
/**
 * The order number of a completed session, read through the narrow `publicReads.orderNumberOf`
 * closure (tenant scoped; it returns the number and nothing else about the order). Only called with
 * a session the route already proved the caller owns. `null` when there is no order yet, when the
 * closure is not wired (a partial `WiredAdmin` in a unit test, like `readCheckoutSettings`), or when
 * the read fails: the thank-you page then simply leaves the number out.
 */
async function orderNumberOfSession(
  admin: WiredAdmin,
  tenantId: string,
  session: CheckoutSession,
): Promise<string | null> {
  if (session.orderRef === null) return null;
  const read = (admin.publicReads as Partial<WiredAdmin["publicReads"]> | undefined)?.orderNumberOf;
  if (read === undefined) return null;
  try {
    return await read(tenantId, session.orderRef);
  } catch {
    return null;
  }
}

function mapSession(
  response: AdminResponse,
  toDto: (session: CheckoutSession) => PublicCheckoutSessionDto,
): AdminResponse {
  if (response.status < 200 || response.status >= 300) return response;
  return { status: response.status, body: toDto(response.body as CheckoutSession) };
}

/**
 * `sessionRef` is the caller's sole proof of ownership. Loads the session and returns it only when
 * `session.sessionRef === sessionRef`. A mismatch, a session from another tenant, and an unknown id
 * all resolve to the SAME 404 — this surface never reveals whether a session exists to a caller who
 * cannot prove they own it.
 */
async function requireOwnedSession(
  admin: WiredAdmin,
  checkoutSessionId: string,
  sessionRef: string,
  tenantId: string,
): Promise<CheckoutSession | AdminResponse> {
  const response = await admin.publicReads.checkout.get({ tenantId, checkoutSessionId });
  if (response.status < 200 || response.status >= 300) {
    return response;
  }
  const session = response.body as CheckoutSession;
  if (session.sessionRef !== sessionRef) {
    return notFoundResponse();
  }
  return session;
}

/**
 * The item snapshot a checkout loads from a cart (Plan 2A: the variant snapshot rides along; every key
 * is absent on a legacy line). Prices come from the cart, which priced them server-side.
 */
export function checkoutItemsOf(
  cart: Cart,
): Parameters<CheckoutController["loadItems"]>[0]["items"] {
  return cart.items.map((item) => ({
    productId: item.productRef.value,
    quantity: item.quantity.value,
    unitPriceAmountMinor: item.unitPrice.amountMinor,
    currency: item.unitPrice.currency,
    ...(item.variantRef === undefined
      ? {}
      : {
          variantId: item.variantRef,
          sku: item.sku,
          title: item.title,
          variantTitle: item.variantTitle,
        }),
  }));
}

export function publicCheckoutRoutes(
  admin: WiredAdmin,
  options: {
    /** Tracking P2-D8: keeps the attribution snapshot of an order. Absent ⇒ `tracking` is accepted and ignored. */
    readonly attributionSnapshots?: CheckoutSnapshotRecorder;
  } = {},
): readonly RouteDefinition[] {
  return withLineImagesOnReads(admin, [
    defineRoute({
      method: "POST",
      path: "/public/checkouts",
      version: 1,
      permission: "checkout:start",
      public: true,
      idempotent: true,
      summary:
        "Public: start a checkout session for the caller's own cart (guest — no customerRef)",
      schema: { body: startCheckoutBody },
      handle: async ({ body, context }) => {
        // Wave 2a (D34): the shop's rules are enforced here, whatever the storefront page shows.
        const settings = await readCheckoutSettings(admin, context.tenantId);
        const loginRequired = await loginRequirement(
          admin,
          context.tenantId,
          resolveCustomerSessionId(context),
          settings,
        );
        if (loginRequired !== null) return loginRequired;
        // SF-1 (A1): the cart is always resolved, even with no shop limit: it must be the caller's own
        // ACTIVE cart before a checkout is bound to it. One read serves the limit check below.
        const bound = await requireBoundCart(
          admin,
          context.tenantId,
          body.cartRef,
          body.sessionRef,
        );
        if (!bound.ok) return bound.response;
        if (settings.cartLineLimit !== null) {
          // The limit may have been lowered after the cart was filled: re-check the cart's own lines.
          const over = bound.cart.items
            .map((line) => cartLineLimitIssue(settings.cartLineLimit, line.quantity.value))
            .find((issue) => issue !== null);
          if (over !== undefined && over !== null) {
            return {
              status: 422,
              body: toErrorEnvelope(new ValidationError("Cart limit exceeded", [over])),
            };
          }
        }
        const started = await admin.publicReads.checkout.start({
          tenantId: context.tenantId,
          cartRef: body.cartRef,
          sessionRef: body.sessionRef,
          currency: body.currency,
        });
        if (started.status < 200 || started.status >= 300) return started;
        const { checkoutSessionId } = started.body as { checkoutSessionId: string };
        const projected = mapSession(
          await admin.publicReads.checkout.get({ tenantId: context.tenantId, checkoutSessionId }),
          toPublicCheckoutSessionDto,
        );
        return projected.status === 200 ? { status: 201, body: projected.body } : projected;
      },
    }),
    defineRoute({
      method: "GET",
      path: "/public/payment-methods",
      version: 1,
      permission: "checkout:read",
      public: true,
      summary: "Public: the payment methods this merchant currently offers (no priority order)",
      schema: {},
      handle: ({ context }) =>
        admin.publicReads.checkout.listPaymentMethods({ tenantId: context.tenantId }),
    }),
    defineRoute({
      method: "GET",
      path: "/public/checkouts/:checkoutSessionId",
      version: 1,
      permission: "checkout:read",
      public: true,
      summary: "Public: get a checkout session the caller's session owns",
      schema: { params: checkoutSessionIdParams, querystring: sessionRefQuery },
      handle: async ({ params, query, context }) => {
        const sessionRef = resolveSessionRef(context, query.sessionRef);
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        return {
          status: 200,
          body: {
            ...toPublicCheckoutSessionDto(
              owned,
              await orderNumberOfSession(admin, context.tenantId, owned),
            ),
            paymentInitiated: owned.paymentIntentRef !== undefined,
          },
        };
      },
    }),
    defineRoute({
      method: "POST",
      path: "/public/checkouts/:checkoutSessionId/items",
      version: 1,
      permission: "checkout:load_items",
      public: true,
      idempotent: true,
      summary:
        "Public: load an item snapshot into the caller's own checkout session, re-derived server-side from the given cart",
      schema: { params: checkoutSessionIdParams, body: itemsBody },
      handle: async ({ params, body, context }) => {
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          body.sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        // Ownership first (a stranger still gets the uniform 404), then the draft lock.
        if (owned.draftTerms !== undefined) return draftLockedResponse();
        // SF-1 (A1): the lines come from the cart this checkout was STARTED from, and from no other
        // (a second cart of the same shopper is the uniform 404). That cart must also belong to the
        // caller — otherwise a guest could load a stranger's cart contents into their own checkout
        // session — and still be active. Ownership is decided before status.
        if (body.cartId !== owned.cartRef) return notFoundResponse();
        const bound = await requireBoundCart(admin, context.tenantId, body.cartId, body.sessionRef);
        if (!bound.ok) return bound.response;
        const items = checkoutItemsOf(bound.cart);
        const settings = await readCheckoutSettings(admin, context.tenantId);
        const result = await admin.publicReads.checkout.loadItems({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
          items,
          ...(settings.cartLineLimit === null ? {} : { maxLineQuantity: settings.cartLineLimit }),
        });
        if (result.status < 200 || result.status >= 300) return withDraftLockedCode(result);
        return mapSession(
          await admin.publicReads.checkout.get({ ...params, tenantId: context.tenantId }),
          toPublicCheckoutSessionDto,
        );
      },
    }),
    defineRoute({
      method: "POST",
      path: "/public/checkouts/:checkoutSessionId/billing-address",
      version: 1,
      permission: "checkout:set_billing_address",
      public: true,
      idempotent: true,
      summary: "Public: set the caller's own checkout session's billing address snapshot",
      schema: { params: checkoutSessionIdParams, body: addressBody },
      handle: async ({ params, body, context }) => {
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          body.sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        const result = await admin.publicReads.checkout.setBillingAddress({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
          name: body.name,
          phone: body.phone,
          line1: body.line1,
          line2: body.line2,
          city: body.city,
          postalCode: body.postalCode ?? "",
          country: body.country,
          ...(body.province === undefined ? {} : { province: body.province }),
        });
        if (result.status < 200 || result.status >= 300) return result;
        return mapSession(
          await admin.publicReads.checkout.get({ ...params, tenantId: context.tenantId }),
          toPublicCheckoutSessionDto,
        );
      },
    }),
    defineRoute({
      method: "POST",
      path: "/public/checkouts/:checkoutSessionId/shipping-address",
      version: 1,
      permission: "checkout:set_shipping_address",
      public: true,
      idempotent: true,
      summary: "Public: set the caller's own checkout session's shipping address snapshot",
      schema: { params: checkoutSessionIdParams, body: addressBody },
      handle: async ({ params, body, context }) => {
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          body.sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        const result = await admin.publicReads.checkout.setShippingAddress({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
          name: body.name,
          phone: body.phone,
          line1: body.line1,
          line2: body.line2,
          city: body.city,
          postalCode: body.postalCode ?? "",
          country: body.country,
          ...(body.province === undefined ? {} : { province: body.province }),
        });
        if (result.status < 200 || result.status >= 300) return result;
        return mapSession(
          await admin.publicReads.checkout.get({ ...params, tenantId: context.tenantId }),
          toPublicCheckoutSessionDto,
        );
      },
    }),
    defineRoute({
      method: "POST",
      path: "/public/checkouts/:checkoutSessionId/contact",
      version: 1,
      permission: "checkout:set_contact_email",
      public: true,
      idempotent: true,
      summary:
        "Public: set the caller's own checkout session's contact email (guest receipt address)",
      schema: { params: checkoutSessionIdParams, body: contactBody },
      handle: async ({ params, body, context }) => {
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          body.sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        const result = await admin.publicReads.checkout.setContactEmail({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
          email: body.email,
          ...(body.marketingOptIn === undefined ? {} : { marketingOptIn: body.marketingOptIn }),
        });
        if (result.status < 200 || result.status >= 300) return result;
        return mapSession(
          await admin.publicReads.checkout.get({ ...params, tenantId: context.tenantId }),
          toPublicCheckoutSessionDto,
        );
      },
    }),
    defineRoute({
      method: "POST",
      path: "/public/checkouts/:checkoutSessionId/shipping-quote",
      version: 1,
      permission: "checkout:request_shipping_quote",
      public: true,
      idempotent: true,
      summary: "Public: request shipping rate quotes for the caller's own checkout session",
      schema: { params: checkoutSessionIdParams, body: sessionRefOnlyBody },
      handle: async ({ params, body, context }) => {
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          body.sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        // A draft's shipping is the merchant's; quoting is read-only in Checkout, so it is refused here.
        if (owned.draftTerms !== undefined) return draftLockedResponse();
        return admin.publicReads.checkout.requestShippingQuote({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
        });
      },
    }),
    defineRoute({
      method: "POST",
      path: "/public/checkouts/:checkoutSessionId/shipping-selection",
      version: 1,
      permission: "checkout:select_shipping",
      public: true,
      idempotent: true,
      summary: "Public: record the shipping method chosen for the caller's own checkout session",
      schema: { params: checkoutSessionIdParams, body: shippingSelectionBody },
      handle: async ({ params, body, context }) => {
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          body.sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        if (owned.draftTerms !== undefined) return draftLockedResponse();
        const result = await admin.publicReads.checkout.selectShipping({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
          method: body.method,
        });
        if (result.status < 200 || result.status >= 300) return withDraftLockedCode(result);
        return mapSession(
          await admin.publicReads.checkout.get({ ...params, tenantId: context.tenantId }),
          toPublicCheckoutSessionDto,
        );
      },
    }),
    defineRoute({
      method: "POST",
      path: "/public/checkouts/:checkoutSessionId/tax",
      version: 1,
      permission: "checkout:request_tax",
      public: true,
      idempotent: true,
      summary: "Public: request a tax snapshot for the caller's own checkout session",
      schema: { params: checkoutSessionIdParams, body: sessionRefOnlyBody },
      handle: async ({ params, body, context }) => {
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          body.sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        return admin.publicReads.checkout.requestTaxCalculation({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
        });
      },
    }),
    defineRoute({
      method: "POST",
      path: "/public/checkouts/:checkoutSessionId/payment-selection",
      version: 1,
      permission: "checkout:select_payment",
      public: true,
      idempotent: true,
      summary: "Public: record the payment method chosen for the caller's own checkout session",
      schema: { params: checkoutSessionIdParams, body: paymentSelectionBody },
      handle: async ({ params, body, context }) => {
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          body.sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        const result = await admin.publicReads.checkout.selectPayment({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
          paymentMethodRef: body.paymentMethodRef,
          provider: body.provider,
        });
        if (result.status < 200 || result.status >= 300) return result;
        return mapSession(
          await admin.publicReads.checkout.get({ ...params, tenantId: context.tenantId }),
          toPublicCheckoutSessionDto,
        );
      },
    }),
    defineRoute({
      method: "POST",
      path: "/public/checkouts/:checkoutSessionId/recalculate",
      version: 1,
      permission: "checkout:recalculate",
      public: true,
      idempotent: true,
      summary: "Public: recalculate totals for the caller's own checkout session",
      schema: { params: checkoutSessionIdParams, body: sessionRefOnlyBody },
      handle: async ({ params, body, context }) => {
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          body.sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        const result = await admin.publicReads.checkout.recalculateTotals({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
        });
        if (result.status < 200 || result.status >= 300) return result;
        return mapSession(
          await admin.publicReads.checkout.get({ ...params, tenantId: context.tenantId }),
          toPublicCheckoutSessionDto,
        );
      },
    }),
    defineRoute({
      method: "POST",
      path: "/public/checkouts/:checkoutSessionId/discount-codes",
      version: 1,
      permission: "checkout:recalculate",
      public: true,
      idempotent: true,
      summary: "Public: apply a discount code to the caller's own checkout session",
      schema: { params: checkoutSessionIdParams, body: discountCodeBody },
      handle: async ({ params, body, context }) => {
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          body.sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        if (owned.draftTerms !== undefined) return draftLockedResponse();
        const result = await admin.publicReads.checkout.addDiscountCode({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
          code: body.code,
        });
        if (result.status < 200 || result.status >= 300) return withDraftLockedCode(result);
        const outcome = result.body as DiscountCodeOutput;
        if (!outcome.applicable) {
          // The reason is a stable token (`not_found`, `minimum_not_met`, …) the storefront words.
          return {
            status: 422,
            body: toErrorEnvelope(
              new ValidationError("Discount code not applied", [
                { field: "code", message: outcome.reason ?? "not_found" },
              ]),
            ),
          };
        }
        return mapSession(
          await admin.publicReads.checkout.get({ ...params, tenantId: context.tenantId }),
          toPublicCheckoutSessionDto,
        );
      },
    }),
    defineRoute({
      method: "DELETE",
      path: "/public/checkouts/:checkoutSessionId/discount-codes/:code",
      version: 1,
      permission: "checkout:recalculate",
      public: true,
      idempotent: true,
      summary: "Public: remove a discount code from the caller's own checkout session",
      schema: { params: discountCodeParams, querystring: sessionRefQuery },
      handle: async ({ params, query, context }) => {
        const sessionRef = resolveSessionRef(context, query.sessionRef);
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        if (owned.draftTerms !== undefined) return draftLockedResponse();
        const result = await admin.publicReads.checkout.removeDiscountCode({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
          code: params.code,
        });
        if (result.status < 200 || result.status >= 300) return withDraftLockedCode(result);
        return mapSession(
          await admin.publicReads.checkout.get({
            tenantId: context.tenantId,
            checkoutSessionId: params.checkoutSessionId,
          }),
          toPublicCheckoutSessionDto,
        );
      },
    }),
    defineRoute({
      method: "POST",
      path: "/public/checkouts/:checkoutSessionId/complete",
      version: 1,
      permission: "checkout:complete",
      public: true,
      idempotent: true,
      summary: "Public: complete the caller's own checkout session, materializing the order",
      schema: { params: checkoutSessionIdParams, body: completeBody },
      handle: async ({ params, body, context }) => {
        const loginRequired = await loginRequirement(
          admin,
          context.tenantId,
          resolveCustomerSessionId(context),
          await readCheckoutSettings(admin, context.tenantId),
        );
        if (loginRequired !== null) return loginRequired;
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          body.sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        // P2-D8: BEFORE the order exists, so any `orders.order.created` finds it. First write wins; never blocks.
        await recordCheckoutSnapshot(
          options.attributionSnapshots,
          context.tenantId,
          params.checkoutSessionId,
          body.tracking,
        );
        const result = await admin.publicReads.checkout.complete({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
          idempotencyKey: body.idempotencyKey,
          // SF-1 (A5b): set here and nowhere else (never read from the JSON body): a guest order is
          // placed only from the shopper's own active cart while it still holds these lines.
          requireCartSnapshot: true,
        });
        // SF-1 (D4): `OUT_OF_STOCK:`, `CART_NOT_ACTIVE:` and `CART_CHANGED:` 409s also carry their code
        // (and `DISCOUNTS_CHANGED:` too; the storefront reads that one by its message prefix).
        if (result.status < 200 || result.status >= 300) return withConflictCode(result);
        const completed = await admin.publicReads.checkout.get({
          ...params,
          tenantId: context.tenantId,
        });
        if (completed.status < 200 || completed.status >= 300) return completed;
        const completedSession = completed.body as CheckoutSession;
        return {
          status: completed.status,
          body: toPublicCheckoutSessionDto(
            completedSession,
            await orderNumberOfSession(admin, context.tenantId, completedSession),
          ),
        };
      },
    }),
    defineRoute({
      method: "POST",
      path: "/public/checkouts/:checkoutSessionId/payment",
      version: 1,
      permission: "checkout:initiate_payment",
      public: true,
      idempotent: true,
      summary:
        "Public: open the payment for the caller's completed checkout, using the method they selected",
      schema: { params: checkoutSessionIdParams, body: initiatePaymentBody },
      handle: async ({ params, body, context }) => {
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          body.sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        return admin.publicReads.checkout.initiatePayment({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
          // The shopper's own route: never a staff-recorded (`manual`) payment, whatever is selected.
          initiatedByStaff: false,
        });
      },
    }),
    defineRoute({
      method: "GET",
      path: "/public/checkouts/:checkoutSessionId/payment-intent-request",
      version: 1,
      permission: "checkout:generate_payment_intent_request",
      public: true,
      summary: "Public: assemble the payment-intent-request snapshot for the caller's own session",
      schema: { params: checkoutSessionIdParams, querystring: sessionRefQuery },
      handle: async ({ params, query, context }) => {
        const sessionRef = resolveSessionRef(context, query.sessionRef);
        const owned = await requireOwnedSession(
          admin,
          params.checkoutSessionId,
          sessionRef,
          context.tenantId,
        );
        if (!(owned instanceof CheckoutSession)) return owned;
        return admin.publicReads.checkout.generatePaymentIntentRequest({
          tenantId: context.tenantId,
          checkoutSessionId: params.checkoutSessionId,
        });
      },
    }),
  ] as readonly RouteDefinition[]);
}
