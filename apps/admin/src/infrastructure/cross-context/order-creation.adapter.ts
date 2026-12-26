import type { OrderController } from "@platform/orders";
import type { OrderCreationPort } from "@platform/checkout";
import type { CustomerController } from "@platform/identity";
import { ValidationError } from "@platform/utils";

interface ResolveGuestCustomerBody {
  readonly customerId: string;
}

interface CreateFromCheckoutBody {
  readonly orderId: string;
  readonly orderNumber: string;
  readonly status: string;
}

type OrderCreationInput = Parameters<OrderCreationPort["create"]>[0];

/**
 * Real `OrderCreationPort` over Orders' own `CreateOrderFromCheckout` use case (Task 17a, C-2) —
 * Checkout's `CompleteCheckout` calls this instead of the offline `InMemoryOrderCreationAdapter`
 * stub (`services/checkout/src/composition.ts`), which fabricated a deterministic `orderRef`
 * without ever creating a real `Order` aggregate.
 *
 * Mapping gaps, documented rather than silently papered over:
 *
 * - `customerRef` undefined (guest checkout) — **CLOSED by WP-1 / G-52 (2026-09-21)**: the adapter
 *   now resolves (finds or creates) a guest customer in Identity from the session's contact email
 *   (`ResolveGuestCustomer`, scoped to `input.tenantId`) and places the order against that id. A
 *   session with no contact email throws a `ValidationError` (a 4xx — the caller can fix it by
 *   supplying an email), not a plain `Error`. Resolving is not authenticating: the guest gets an
 *   order attached to that customer, never a session as them. The paragraph below is kept as the
 *   record of the original limitation and the decision that closed it.
 * - (historical) `customerRef` undefined (guest checkout): `CreateOrderFromCheckout`'s input requires a
 *   non-optional `customerRef: string`, but `OrderCreationPort.create`'s `customerRef` is
 *   `string | undefined` because `CheckoutSession` supports guest checkout (`session.isGuest`).
 *   This adapter throws rather than fabricating a placeholder value like `"guest"` — guest
 *   checkout cannot complete an order today; that is a known, deliberate C-2 scope boundary that
 *   needs a product decision (e.g. "require account creation before order creation" or "widen
 *   Orders to accept a nullable customerRef") before it can be closed.
 * - **Order line names (Plan 2A).** A line that carries the product title snapshotted at cart-add
 *   time (`CheckoutItem.title`) is named by it, and also passes its `variantRef`, `sku` and
 *   `variantTitle`. Only a LEGACY line (added before variants were tracked, so with no title) still
 *   falls back to the product ref as its name, exactly as before.
 * - **Shipping method (Plan 3B).** The method the shopper selected (`CheckoutSession.shippingSelection`)
 *   travels as `input.shippingMethod` and is snapshotted into the order's `totals` JSON, so the admin
 *   can show "Delivery method" without asking Checkout. Orders placed before this have none.
 * - **Province, rate name and tax (Plan 3C).** Both addresses carry their `province` (ISO 3166-2), and the
 *   totals carry `shippingName` and `taxIncluded`, so the order records how its tax was worked out.
 * - **Recipient (Plan 3A).** `CheckoutAddress.name`, `phone` and `line2` travel to Orders' address
 *   input (`name`, `phone`, `line2`); Orders persists them as `recipient_name`, `phone` and `line2`.
 *
 * Residual idempotency risk — documented, not closed here, and WIDER than a crash window (an
 * earlier revision of this comment understated it; corrected per the C-2 final review):
 * `OrderRepository` has no `findByIdempotencyKey`/`findByCheckoutRef`, so
 * `CreateOrderFromCheckout` itself does not dedupe by `checkoutRef` or by the `idempotencyKey` this
 * port receives (the parameter is accepted for shape-compatibility with `OrderCreationPort` and
 * future use, but this adapter does not act on it yet). `CompleteCheckout` (Task 16) closes only
 * the case where the session was already persisted as completed — its state short-circuit means a
 * caller retrying AFTER a fully successful completion never re-reaches this adapter. Two distinct
 * holes remain, both producing duplicate `Order` aggregates for one checkout session:
 *
 *  - **Any failure after order creation, not just a process crash.** `create()` here runs inside
 *    `CompleteCheckout`'s `unitOfWork.run` but opens its OWN `unitOfWork.run` (inside
 *    `CreateOrderFromCheckout`), so the order can commit while the enclosing session write does
 *    not. Anything that fails between the two — `session.complete()` throwing, the session `save`
 *    failing, the outer transaction rolling back, a network/timeout error surfacing to the caller —
 *    leaves a live `Order` with no `orderRef` recorded on the session. The ordinary retry that
 *    follows calls `create()` again and mints a second order. This is the ERROR path, not a rare
 *    crash window.
 *  - **Concurrent double-submit.** Two `/complete` requests for the same session racing each other
 *    both read `session.orderRef === null` before either writes, so the state short-circuit sees
 *    nothing to short-circuit on and both call `create()`. No lock, unique constraint, or
 *    idempotency record stands between them.
 *
 * Partly mitigated since PR #29 review-2: `CompleteCheckout` now asks `CheckoutExistingOrderAdapter`
 * (Orders' `FindOrderByCheckoutRef`) for the session's live order before calling `create()`, and reuses it,
 * so the sequential failure path above (order committed, session save lost an optimistic-lock race, the
 * retry runs) no longer mints a second order. The CONCURRENT double-submit hole stays open: two
 * executions that both look up before either creates still both create (no lock or unique index).
 *
 * Closing either needs a real transaction-boundary redesign (a shared transaction across the two
 * contexts, or an idempotency record keyed on `checkoutRef`/`idempotencyKey` with a unique
 * constraint behind it) — a design decision with several valid shapes, deliberately not made
 * unilaterally here. Tracked as a known residual risk, same posture as `OrdersPaymentAdapter`'s
 * documented concurrent-capture window.
 */
export class OrderCreationAdapter implements OrderCreationPort {
  private readonly orders: Pick<OrderController, "createFromCheckout">;
  private readonly customers: Pick<CustomerController, "resolveGuestCustomer">;

  /** ADR-0014 (WP-10, T10.3): stateless per tenant — `OrderCreationPort.create`'s input carries `tenantId`. */
  constructor(
    orders: Pick<OrderController, "createFromCheckout">,
    customers: Pick<CustomerController, "resolveGuestCustomer">,
  ) {
    this.orders = orders;
    this.customers = customers;
  }

  async create(
    input: OrderCreationInput,
  ): Promise<{ readonly orderRef: string; readonly customerRef: string }> {
    const customerRef = input.customerRef ?? (await this.resolveGuestCustomerRef(input));

    // By position: Promotions numbered the lines that way, and two lines may carry the same product.
    const lineDiscounts =
      input.lineDiscounts === undefined
        ? undefined
        : new Map(input.lineDiscounts.map((line) => [line.lineRef, line.amountMinor]));

    const response = await this.orders.createFromCheckout({
      tenantId: input.tenantId,
      checkoutRef: input.checkoutSessionId,
      customerRef,
      currency: input.currency,
      items: input.items.map((item, position) => ({
        productId: item.productRef,
        // The real product title when the line carries one; legacy lines keep the ref — see the
        // class doc comment.
        name: item.title ?? item.productRef,
        unitPriceAmountMinor: item.unitPriceAmountMinor,
        quantity: item.quantity,
        ...(lineDiscounts === undefined
          ? {}
          : { discountMinor: lineDiscounts.get(String(position)) ?? 0 }),
        ...(item.variantRef === undefined
          ? {}
          : {
              variantRef: item.variantRef,
              sku: item.sku,
              variantTitle: item.variantTitle,
            }),
      })),
      billingAddress: {
        name: input.billingAddress.name,
        phone: input.billingAddress.phone,
        line1: input.billingAddress.line1,
        line2: input.billingAddress.line2,
        city: input.billingAddress.city,
        postalCode: input.billingAddress.postalCode,
        country: input.billingAddress.country,
        ...(input.billingAddress.province === undefined
          ? {}
          : { province: input.billingAddress.province }),
      },
      shippingAddress: {
        name: input.shippingAddress.name,
        phone: input.shippingAddress.phone,
        line1: input.shippingAddress.line1,
        line2: input.shippingAddress.line2,
        city: input.shippingAddress.city,
        postalCode: input.shippingAddress.postalCode,
        country: input.shippingAddress.country,
        ...(input.shippingAddress.province === undefined
          ? {}
          : { province: input.shippingAddress.province }),
      },
      totals: {
        subtotalMinor: input.totals.subtotalMinor,
        taxMinor: input.totals.taxMinor,
        shippingMinor: input.totals.shippingMinor,
        discountMinor: input.totals.discountMinor,
        totalMinor: input.totals.totalMinor,
        // Plan 3B: snapshotted into the order's totals JSON (no migration). Absent when the session
        // selected no shipping method — never a default.
        ...(input.shippingMethod === undefined ? {} : { shippingMethod: input.shippingMethod }),
        // Plan 3C: the rate's name as the shopper saw it, and whether the tax is inside the prices
        // (so the order page can say "Including EGP 14.00 in taxes" instead of adding it again).
        ...(input.totals.shippingName === undefined
          ? {}
          : { shippingName: input.totals.shippingName }),
        taxIncluded: input.totals.taxIncluded,
        // Phase 2: the free-shipping part and each discount, as the shopper saw them at checkout.
        ...(input.totals.shippingDiscountMinor === 0
          ? {}
          : { shippingDiscountMinor: input.totals.shippingDiscountMinor }),
        ...(input.discounts === undefined || input.discounts.length === 0
          ? {}
          : {
              discounts: input.discounts.map((d) => ({
                title: d.title,
                ...(d.code === undefined ? {} : { code: d.code }),
                discountClass: d.discountClass,
                amountMinor: d.amountMinor,
              })),
            }),
      },
    });

    if (response.status !== 201) {
      throw new Error(
        `OrderCreationAdapter: createFromCheckout failed for checkout session ` +
          `"${input.checkoutSessionId}" (status ${response.status}): ` +
          `${JSON.stringify(response.body)}`,
      );
    }

    const { orderId } = response.body as CreateFromCheckoutBody;
    // Wave 2a: the customer the order was placed for, so Checkout can attach the shopper's marketing
    // consent to them (a signed-in customer, or the guest customer resolved from the contact email).
    return { orderRef: orderId, customerRef };
  }

  /**
   * Guest checkout: find-or-create the customer for the session's contact email, in the session's
   * own tenant (`input.tenantId` — never a default, never re-read from a request header).
   */
  private async resolveGuestCustomerRef(input: OrderCreationInput): Promise<string> {
    if (input.contactEmail === undefined) {
      throw new ValidationError(
        `Checkout session "${input.checkoutSessionId}" has no customer and no contact email — ` +
          `a guest must provide an email address before the order can be placed`,
        [{ field: "email", message: "required to complete a guest checkout" }],
      );
    }
    const response = await this.customers.resolveGuestCustomer({
      email: input.contactEmail,
      // The session carries no name; the local part is a display placeholder, never an identifier.
      name: input.contactEmail.split("@")[0] ?? input.contactEmail,
      tenantId: input.tenantId,
    });
    if (response.status !== 200) {
      throw new Error(
        `OrderCreationAdapter: could not resolve a guest customer for checkout session ` +
          `"${input.checkoutSessionId}" (status ${response.status}): ` +
          `${JSON.stringify(response.body)}`,
      );
    }
    return (response.body as ResolveGuestCustomerBody).customerId;
  }
}
