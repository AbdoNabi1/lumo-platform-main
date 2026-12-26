import type { StockShortLine } from "../domain/out-of-stock-error";
import type { CheckoutAddress } from "../domain/value-objects/checkout-address";
import type { CheckoutItem } from "../domain/value-objects/checkout-item";
import type { CheckoutTotals } from "../domain/value-objects/checkout-totals";
import type {
  AppliedDiscountSnapshot,
  DiscountSnapshot,
} from "../domain/value-objects/discount-snapshot";

export interface PricingValidationResult {
  readonly valid: boolean;
  readonly reason?: string;
}

/** Requests price validation for the session's item snapshots — Checkout never prices anything itself. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface PricingValidationPort {
  validate(
    items: readonly CheckoutItem[],
    currency: string,
    tenantId: string,
  ): Promise<PricingValidationResult>;
}

export type { StockShortLine } from "../domain/out-of-stock-error";

export interface InventoryValidationResult {
  readonly valid: boolean;
  readonly reason?: string;
  readonly lines?: readonly StockShortLine[];
}

/** Requests stock-availability validation — Checkout never reserves/modifies stock itself. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface InventoryValidationPort {
  validate(items: readonly CheckoutItem[], tenantId: string): Promise<InventoryValidationResult>;
}

export type StockReservationResult =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Plan 3C (G-114): holds the stock for a freshly placed order, the way Shopify does when the order is
 * created. `reserve` is the race-proof second check behind `InventoryValidationPort`; `release` gives
 * back whatever was held for the order, and is how a half-reserved order is undone. `items` are the
 * session's lines; the implementation decides where each is taken from. A line that does not track
 * stock, or that keeps selling when out of stock, never makes `reserve` fail for lack of it.
 * ADR-0014: `tenantId` is an explicit per-call parameter.
 */
export interface OrderStockReservationPort {
  reserve(
    orderId: string,
    items: readonly CheckoutItem[],
    tenantId: string,
  ): Promise<StockReservationResult>;
  release(orderId: string, tenantId: string): Promise<void>;
}

/**
 * Wave 2b: told once an order has been placed and its checkout committed, so the customer and the
 * staff can be mailed. Called AFTER the commit and best effort: a failure here never undoes or fails
 * the order. Orders the checkout undid (no stock) never reach it. ADR-0014: explicit `tenantId`.
 */
export interface OrderPlacedPort {
  orderPlaced(input: {
    readonly tenantId: string;
    readonly orderRef: string;
    readonly customerRef: string | undefined;
  }): Promise<void>;
}

/**
 * SF-1 (D1): once an order is placed and its checkout committed, the shopper's cart is consumed
 * (moved to `checked_out`), like Shopify deleting the cart when checkout completes. Called AFTER the
 * commit and AWAITED (the storefront reads the cart count right after /complete answers, so a
 * fire-and-forget call would race it) but best effort: a throw is logged by the caller and never
 * fails or rolls back the order. Never called for a draft/invoice session, for a session with no
 * order, or for an order the checkout undid (no stock). ADR-0014: explicit `tenantId`.
 */
export interface CartConsumptionPort {
  consume(input: {
    readonly tenantId: string;
    /** `session.cartRef`: the cart the checkout was started from. */
    readonly cartRef: string;
    readonly checkoutSessionId: string;
    /** `session.sessionRef`: the adapter refuses a cart that belongs to another guest session. */
    readonly sessionRef: string;
  }): Promise<void>;
}

/** What a cart looks like to the checkout that was started from it (SF-1 A1/A5b). */
export type CartSnapshotState = "match" | "missing" | "inactive" | "changed";

/**
 * SF-1 (A5b): before a guest order is placed, the cart the checkout was started from must still be
 * the shopper's own ACTIVE cart and hold exactly the lines the checkout holds. `missing` covers an
 * unknown, foreign-tenant and foreign-session cart alike (never revealed apart); `inactive` is an
 * owned cart that is no longer active (already ordered); `changed` is an owned active cart whose
 * lines (productId, variantId-or-null, quantity, as an unordered multiset) differ. An infrastructure
 * failure throws, and the caller fails closed. ADR-0014: explicit `tenantId`.
 */
export interface CartSnapshotPort {
  check(input: {
    readonly tenantId: string;
    readonly sessionRef: string;
    readonly cartRef: string;
    readonly items: readonly CheckoutItem[];
  }): Promise<CartSnapshotState>;
}

/** Plan 3C: cancels an order Checkout just placed but could not reserve stock for. ADR-0014: explicit `tenantId`. */
export interface OrderCancellationPort {
  cancel(orderId: string, tenantId: string): Promise<void>;
}

export interface TaxCalculationResult {
  readonly taxMinor: number;
  /** Plan 3C: true when the tax is already inside the prices (Shopify "All prices include tax"). */
  readonly included: boolean;
}

/**
 * Requests a tax calculation from Finance (ADR-0024) — Checkout stores the returned snapshot
 * verbatim, never computes tax. Plan 3C: the destination carries the province (a province rate
 * replaces the country's), `shippingMinor` is the chosen shipping price (taxed only when the shop
 * charges tax on shipping), and the implementation resolves each line's `taxable` flag from Catalog —
 * never from the session. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter.
 */
export interface TaxCalculationPort {
  calculate(
    items: readonly CheckoutItem[],
    destination: { readonly country: string; readonly province?: string | undefined },
    shippingMinor: number,
    currency: string,
    tenantId: string,
    /**
     * What the order gave away before tax: Finance works the tax out AFTER discounts, like Shopify.
     * Optional so implementations written before discounts existed stay valid.
     */
    discounts?: { readonly orderMinor: number; readonly shippingMinor: number },
  ): Promise<TaxCalculationResult>;
}

export interface ShippingQuote {
  /** The shipping rate's id; the checkout selects by it. */
  readonly method: string;
  /** What the shopper sees ("Standard"). */
  readonly name: string;
  readonly rateAmountMinor: number;
  readonly description?: string | undefined;
}

/**
 * Requests shipping rate quotes from Shipping — Checkout stores the chosen quote's snapshot verbatim,
 * never computes rates. Plan 3C: the quote depends on the zone the address falls in and on the
 * lines (order price, weight, whether anything needs shipping); the implementation resolves each
 * line's `requiresShipping` and weight from Catalog — never from the session. No quotes means the shop
 * does not ship to this address. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter.
 */
export interface ShippingCalculationPort {
  quote(
    shippingAddress: {
      readonly country: string;
      readonly province?: string | undefined;
      readonly postalCode: string;
    },
    items: readonly CheckoutItem[],
    currency: string,
    tenantId: string,
  ): Promise<readonly ShippingQuote[]>;
}

export interface PromotionValidationResult {
  readonly valid: boolean;
  readonly discountMinor: number;
  readonly reason?: string;
}

/**
 * Requests promotion/coupon validation — Checkout is reference-only, never computes/applies a
 * discount itself.
 *
 * Widened (Phase 3 Task 11, C-3) from `validate(promotionRef, currency)`: the only owning
 * capability that computes a real discount, Promotions' `EvaluatePromotions`, evaluates rules
 * against a cart snapshot (product/category refs, quantities, subtotal) — a bare promotion
 * reference and currency carry none of that. `items` and `customerRef` give an implementation
 * enough to build that snapshot; mirrors `PricingValidationPort`/`InventoryValidationPort`, which
 * already take `items` for the same reason.
 * ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter.
 */
export interface PromotionValidationPort {
  validate(
    items: readonly CheckoutItem[],
    customerRef: string | undefined,
    promotionRef: string | undefined,
    currency: string,
    tenantId: string,
  ): Promise<PromotionValidationResult>;
  /**
   * Phase 2: decides every discount for the session — entered codes and automatic discounts —
   * against its lines, destination and selected rate. Checkout stores the answer verbatim.
   */
  evaluate(input: DiscountEvaluationInput): Promise<DiscountSnapshot>;
}

/** What Checkout tells Promotions about a session so it can decide every discount (Phase 2). */
export interface DiscountEvaluationInput {
  readonly tenantId: string;
  readonly items: readonly CheckoutItem[];
  /** Destination country and the selected rate; null until both an address and a method exist. */
  readonly shipping: { readonly countryCode: string; readonly rateMinor: number } | null;
  readonly customerRef?: string;
  readonly email?: string;
  readonly codes: readonly string[];
}

/** Records the discounts an order was placed with, so usage limits count them (Phase 2). */
export interface DiscountUsagePort {
  record(input: {
    readonly tenantId: string;
    readonly orderRef: string;
    readonly customerRef?: string;
    readonly email?: string;
    readonly applied: readonly AppliedDiscountSnapshot[];
  }): Promise<void>;
}

/**
 * C-2: the outbound seam Checkout uses to materialize an order from a completed session. Checkout
 * owns the session lifecycle, never the Order aggregate — this port is how the boundary is crossed
 * without Checkout importing @platform/orders.
 *
 * Shaped to match `CheckoutSession.generateOrderDraft()`'s `OrderDraft` (plus `idempotencyKey`)
 * rather than a flattened summary: Orders' `CreateOrderFromCheckout` needs `billingAddress` and the
 * full subtotal/tax/shipping/discount/total breakdown to build its `OrderTotalsSnapshot`, which a
 * single `totalAmountMinor` cannot reconstruct. `customerRef` is optional because `CheckoutSession`
 * supports guest checkout (`session.isGuest`) — the adapter implementing this port decides what to
 * do when it's undefined.
 */
export interface OrderCreationPort {
  create(input: {
    /** ADR-0014 (WP-10, T10.3): the request's tenant. */
    readonly tenantId: string;
    readonly checkoutSessionId: string;
    readonly customerRef: string | undefined;
    /**
     * A guest session's receipt address (WP-1, G-52). Only meaningful when `customerRef` is
     * undefined: the implementation resolves a customer from it. Never proof of identity.
     */
    readonly contactEmail?: string;
    readonly currency: string;
    readonly items: readonly CheckoutItem[];
    readonly billingAddress: CheckoutAddress;
    readonly shippingAddress: CheckoutAddress;
    readonly totals: CheckoutTotals;
    /** The shipping method the shopper selected (Plan 3B); the order snapshots it with the totals. */
    readonly shippingMethod?: string;
    /** Phase 2: the discounts the shopper got, as shown at checkout; absent when none. */
    readonly discounts?: readonly AppliedDiscountSnapshot[];
    /**
     * What the discounts took off each line, by the line's position in `items` (`"0"`, `"1"`, …); a line
     * left out got nothing. Absent when the session has no discount snapshot: nothing is known per line.
     */
    readonly lineDiscounts?: readonly { readonly lineRef: string; readonly amountMinor: number }[];
    readonly idempotencyKey: string;
  }): Promise<{
    readonly orderRef: string;
    /**
     * Wave 2a: the Identity customer the order was placed for (the signed-in customer, or the guest
     * customer resolved from the contact email). Absent when the implementation has none to name.
     */
    readonly customerRef?: string;
  }>;
}

/**
 * Defence in depth for "one checkout session, one order". `OrderCreationPort.create` commits the
 * order in Orders' OWN transaction, before the session records its `orderRef`. If the session's save
 * then fails (an optimistic-lock conflict from a write that landed meanwhile), the order exists with
 * no reference on the session, and the retry that follows would create a second one. Before creating,
 * `CompleteCheckout` asks this port whether the session already has a live order, and reuses it.
 *
 * Read-only and tenant-scoped (ADR-0014: explicit `tenantId`). A CANCELLED order does not count: the
 * stock-shortage undo cancels the order it just placed and leaves the session open on purpose, so the
 * shopper can complete again and get a new order. A lookup that throws is a failure, never "none":
 * the caller must not create an order it could not rule out a duplicate for.
 */
export interface ExistingOrderLookupPort {
  findForCheckout(input: {
    readonly tenantId: string;
    readonly checkoutSessionId: string;
  }): Promise<{
    readonly orderRef: string;
    /** The Identity customer the order was placed for, when the implementation knows it. */
    readonly customerRef?: string;
  } | null>;
}

/**
 * Wave 2a: records that the shopper ticked "email me news and offers" at checkout. Identity owns the
 * consent; Checkout only says WHO agreed (the order's customer) and in WHICH checkout.
 */
export interface ShopperMarketingConsentPort {
  record(input: {
    readonly tenantId: string;
    readonly customerRef: string;
    readonly checkoutSessionId: string;
  }): Promise<void>;
}

/**
 * Which payment methods this merchant currently offers (WP-13). Checkout never decides this — it
 * asks the owning context (Payments) and only ever validates the shopper's choice against the
 * answer. The list carries no priority: nothing here, or downstream, picks its first entry.
 * ADR-0014: `tenantId` is an explicit per-call parameter.
 */
export interface PaymentMethodPort {
  enabledMethods(tenantId: string): Promise<readonly string[]>;
}

/**
 * Opens the payment for a completed checkout's order, using EXACTLY the method the shopper selected
 * (WP-13, decision 3) — `provider` is an input the caller passes through from the session's own
 * selection; no implementation may substitute, default or prefer another. Amount and currency come
 * from the session's server-derived totals, never from a client. ADR-0014: tenant per call.
 */
export interface PaymentInitiationPort {
  initiate(input: {
    readonly tenantId: string;
    readonly orderRef: string;
    readonly provider: string;
    readonly amountMinor: number;
    readonly currency: string;
    /**
     * True only when the session being paid is a DRAFT order's (`draftTerms` present), read from the
     * session by `InitiatePayment` — it lets Payments open a staff-recorded (`manual`) payment. Absent
     * or false for every shopper checkout (order operations Part 4, Ruling 8).
     */
    readonly allowStaffRecorded?: boolean;
  }): Promise<{
    readonly paymentIntentId: string;
    readonly status: string;
    readonly provider: string;
    /** Where the shopper completes an online payment (a hosted-checkout URL / client secret). Absent for cash on delivery. */
    readonly clientHandle?: string;
  }>;
}

/**
 * Order operations Part 4 (spec §4.6 decision): tells Orders a draft order's checkout became an order.
 * Best effort; safe to repeat, because Orders changes nothing when the same order completes the same
 * draft again; a refusal is thrown with its reason, which Checkout logs. `actorRef` is the staff
 * member when the merchant completed it, absent when the shopper paid through the invoice link.
 */
export interface DraftOrderCompletionPort {
  complete(input: {
    readonly tenantId: string;
    readonly draftOrderRef: string;
    readonly orderRef: string;
    readonly actorRef?: string;
  }): Promise<void>;
}
