import { describe, expect, it, vi } from "vitest";
import type { Clock, IdGenerator, Principal } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { CheckoutSession } from "@platform/checkout";
import { mapError, type RouteDefinition } from "@platform/http";
import type { Customer } from "@platform/identity";
import type { Order } from "@platform/orders";
import { ValidationError } from "@platform/utils";
import { wireAdmin, type WiredAdmin } from "../composition";
import { publicAuthRoutes } from "./public-auth-routes";
import { publicCartRoutes } from "./public-cart-routes";
import { publicLoyaltyRoutes } from "./public-loyalty-routes";
import { publicWishlistRoutes } from "./public-wishlist-routes";
import { publicCheckoutRoutes, type PublicCheckoutSessionDto } from "./public-checkout-routes";
import {
  controllerDriver,
  seedSingleVariantProduct,
  type SeededProduct,
} from "./testing/seed-catalog";
import { controllerStockDriver, seedStock } from "./testing/seed-stock";

/**
 * Public Checkout HTTP surface (Phase 2 — Public checkout). Drives the REAL `wireAdmin()`
 * composition (in-memory branch) through the actual `RouteDefinition.handle()` boundary — same
 * technique `public-cart-routes.test.ts` and `cart-checkout-pricing-security.e2e.test.ts` use.
 * `wireAdmin` is used (rather than `wireCheckout`/`wireCart` standalone) because the `items` route
 * re-derives line items from a real Cart, whose price in turn comes from a real, published Catalog
 * variant (Plan 2A) — exercising the same server-side price resolution the guest cart surface
 * already relies on.
 *
 * `complete()` for a guest session is a real success path since WP-1 (G-52): the session carries a
 * contact email, `OrderCreationAdapter` resolves a guest customer from it, and an order exists
 * afterwards. (Before WP-1 this suite documented the C-2 rejection instead — see the
 * `docs/plans/BLOCKERS.md` T2.3 entry for the history.)
 */

const clock: Clock = { now: () => new Date("2026-08-29T00:00:00.000Z") };
const staff: Principal = {
  id: "staff-1",
  kind: "staff",
  roles: ["admin"],
  tenantId: "tenant-local",
};

function buildAdmin(paymentMethods?: {
  enabledMethods(tenantId: string): Promise<readonly string[]>;
}): WiredAdmin {
  let n = 0;
  const idGenerator: IdGenerator = { generate: () => `id-${(n += 1)}` };
  return wireAdmin({
    serializer: new InMemoryEventSerializer(),
    idGenerator,
    clock,
    paymentMethods,
  });
}

/**
 * One published single-variant Catalog product — what the cart prices a line from (Plan 2A) — with
 * stock at a location, because completing a checkout now refuses a line nothing can cover (Plan
 * 2B-3, via the shared `seed-stock` helper).
 */
async function seedProduct(admin: WiredAdmin, amountMinor: number): Promise<SeededProduct> {
  const product = await seedSingleVariantProduct(
    controllerDriver(admin.publicReads.products, "tenant-local"),
    "P-1",
    amountMinor,
  );
  await seedStock(controllerStockDriver(admin.inventory, staff, "tenant-local"), {
    productId: product.productId,
    variantId: product.variantId,
    quantity: 100,
  });
  return product;
}

interface Response {
  readonly status: number;
  readonly body: unknown;
}

function byPathAndMethod(
  routes: readonly RouteDefinition[],
  method: string,
  path: string,
): RouteDefinition {
  const route = routes.find((r) => r.method === method && r.path === path);
  if (route === undefined) throw new Error(`no route ${method} ${path}`);
  return route;
}

function publicContext(sessionRef?: string) {
  return {
    tenantId: "tenant-local",
    principal: { id: "public", kind: "customer", roles: [] },
    requestId: "req-1",
    headers: sessionRef === undefined ? {} : { "x-cart-session": sessionRef },
  };
}

function routesFor(admin: WiredAdmin) {
  const cart = publicCartRoutes(admin);
  const checkout = publicCheckoutRoutes(admin);

  const createCart = (sessionRef: string, currency = "USD"): Promise<Response> =>
    byPathAndMethod(cart, "POST", "/public/carts").handle({
      body: { sessionRef, currency },
      params: {},
      query: {},
      context: publicContext(),
    } as never) as Promise<Response>;

  const addCartItem = (
    cartId: string,
    sessionRef: string,
    productId: string,
    quantity: number,
  ): Promise<Response> =>
    byPathAndMethod(cart, "POST", "/public/carts/:cartId/items").handle({
      body: { sessionRef, productId, quantity },
      params: { cartId },
      query: {},
      context: publicContext(),
    } as never) as Promise<Response>;

  const start = (body: unknown): Promise<Response> =>
    byPathAndMethod(checkout, "POST", "/public/checkouts").handle({
      body,
      params: {},
      query: {},
      context: publicContext(),
    } as never) as Promise<Response>;

  const get = (checkoutSessionId: string, sessionRef: string | undefined): Promise<Response> =>
    byPathAndMethod(checkout, "GET", "/public/checkouts/:checkoutSessionId").handle({
      body: undefined,
      params: { checkoutSessionId },
      query: {},
      context: publicContext(sessionRef),
    } as never) as Promise<Response>;

  const items = (checkoutSessionId: string, body: unknown): Promise<Response> =>
    byPathAndMethod(checkout, "POST", "/public/checkouts/:checkoutSessionId/items").handle({
      body,
      params: { checkoutSessionId },
      query: {},
      context: publicContext(),
    } as never) as Promise<Response>;

  const billingAddress = (checkoutSessionId: string, body: unknown): Promise<Response> =>
    byPathAndMethod(
      checkout,
      "POST",
      "/public/checkouts/:checkoutSessionId/billing-address",
    ).handle({
      body,
      params: { checkoutSessionId },
      query: {},
      context: publicContext(),
    } as never) as Promise<Response>;

  const shippingAddress = (checkoutSessionId: string, body: unknown): Promise<Response> =>
    byPathAndMethod(
      checkout,
      "POST",
      "/public/checkouts/:checkoutSessionId/shipping-address",
    ).handle({
      body,
      params: { checkoutSessionId },
      query: {},
      context: publicContext(),
    } as never) as Promise<Response>;

  const contact = (checkoutSessionId: string, body: unknown): Promise<Response> =>
    byPathAndMethod(checkout, "POST", "/public/checkouts/:checkoutSessionId/contact").handle({
      body,
      params: { checkoutSessionId },
      query: {},
      context: publicContext(),
    } as never) as Promise<Response>;

  const shippingQuote = (checkoutSessionId: string, body: unknown): Promise<Response> =>
    byPathAndMethod(checkout, "POST", "/public/checkouts/:checkoutSessionId/shipping-quote").handle(
      {
        body,
        params: { checkoutSessionId },
        query: {},
        context: publicContext(),
      } as never,
    ) as Promise<Response>;

  const shippingSelection = (checkoutSessionId: string, body: unknown): Promise<Response> =>
    byPathAndMethod(
      checkout,
      "POST",
      "/public/checkouts/:checkoutSessionId/shipping-selection",
    ).handle({
      body,
      params: { checkoutSessionId },
      query: {},
      context: publicContext(),
    } as never) as Promise<Response>;

  const tax = (checkoutSessionId: string, body: unknown): Promise<Response> =>
    byPathAndMethod(checkout, "POST", "/public/checkouts/:checkoutSessionId/tax").handle({
      body,
      params: { checkoutSessionId },
      query: {},
      context: publicContext(),
    } as never) as Promise<Response>;

  const paymentSelection = (checkoutSessionId: string, body: unknown): Promise<Response> =>
    byPathAndMethod(
      checkout,
      "POST",
      "/public/checkouts/:checkoutSessionId/payment-selection",
    ).handle({
      body,
      params: { checkoutSessionId },
      query: {},
      context: publicContext(),
    } as never) as Promise<Response>;

  const recalculate = (checkoutSessionId: string, body: unknown): Promise<Response> =>
    byPathAndMethod(checkout, "POST", "/public/checkouts/:checkoutSessionId/recalculate").handle({
      body,
      params: { checkoutSessionId },
      query: {},
      context: publicContext(),
    } as never) as Promise<Response>;

  const complete = (checkoutSessionId: string, body: unknown): Promise<Response> =>
    byPathAndMethod(checkout, "POST", "/public/checkouts/:checkoutSessionId/complete").handle({
      body,
      params: { checkoutSessionId },
      query: {},
      context: publicContext(),
    } as never) as Promise<Response>;

  const paymentIntentRequest = (
    checkoutSessionId: string,
    sessionRef: string | undefined,
  ): Promise<Response> =>
    byPathAndMethod(
      checkout,
      "GET",
      "/public/checkouts/:checkoutSessionId/payment-intent-request",
    ).handle({
      body: undefined,
      params: { checkoutSessionId },
      query: {},
      context: publicContext(sessionRef),
    } as never) as Promise<Response>;

  return {
    routes: checkout,
    schemaOf: (method: string, path: string) => byPathAndMethod(checkout, method, path).schema.body,
    createCart,
    addCartItem,
    start,
    get,
    items,
    billingAddress,
    shippingAddress,
    contact,
    shippingQuote,
    shippingSelection,
    tax,
    paymentSelection,
    recalculate,
    complete,
    paymentIntentRequest,
  };
}

function unwrap<T>(response: Response, action: string): T {
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`${action} failed (${response.status}): ${JSON.stringify(response.body)}`);
  }
  return response.body as T;
}

const address = {
  line1: "1 Main St",
  city: "Springfield",
  postalCode: "00000",
  country: "US",
};

const seededProducts = new WeakMap<WiredAdmin, SeededProduct>();

/**
 * Drives a guest session all the way to "ready to complete" (items, both addresses, shipping,
 * payment, totals) and — when `email` is given — a contact email. Seeds the one published product the
 * cart needs, once per admin.
 */
async function readyGuestCheckout(rawAdmin: WiredAdmin, sessionRef: string, email?: string) {
  let product = seededProducts.get(rawAdmin);
  if (product === undefined) {
    product = await seedProduct(rawAdmin, 1999);
    seededProducts.set(rawAdmin, product);
  }
  const admin = routesFor(rawAdmin);
  const cart = unwrap<{ id: string }>(await admin.createCart(sessionRef), "create cart");
  await admin.addCartItem(cart.id, sessionRef, product.productId, 1);
  const started = unwrap<PublicCheckoutSessionDto>(
    await admin.start({ sessionRef, cartRef: cart.id, currency: "USD" }),
    "start checkout",
  );
  const checkoutId = started.id;
  await admin.items(checkoutId, { sessionRef, cartId: cart.id });
  await admin.billingAddress(checkoutId, { sessionRef, ...address });
  await admin.shippingAddress(checkoutId, { sessionRef, ...address });
  await admin.shippingSelection(checkoutId, { sessionRef, method: "standard" });
  await admin.paymentSelection(checkoutId, {
    sessionRef,
    paymentMethodRef: "pm_1",
    provider: "stripe",
  });
  if (email !== undefined)
    unwrap(await admin.contact(checkoutId, { sessionRef, email }), "contact");
  await admin.recalculate(checkoutId, { sessionRef });
  return { admin, checkoutId, sessionRef };
}

async function orderOf(rawAdmin: WiredAdmin, orderId: string): Promise<Order> {
  const response = await rawAdmin.orders.getOrder(staff, { tenantId: "tenant-local", orderId });
  if (response.status !== 200) {
    throw new Error(
      `order ${orderId} not found (${response.status}): ${JSON.stringify(response.body)}`,
    );
  }
  return response.body as Order;
}

async function customerOf(rawAdmin: WiredAdmin, customerId: string): Promise<Customer> {
  const response = await rawAdmin.publicReads.customers.getCustomer({
    tenantId: "tenant-local",
    customerId,
  });
  if (response.status !== 200) {
    throw new Error(`customer ${customerId} not found (${response.status})`);
  }
  return response.body as Customer;
}

function callAuth(
  rawAdmin: WiredAdmin,
  method: string,
  path: string,
  options: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<Response> {
  const route = byPathAndMethod(publicAuthRoutes(rawAdmin), method, path);
  return route.handle({
    body: options.body ?? {},
    params: {},
    query: {},
    context: {
      tenantId: "tenant-local",
      principal: { id: "public", kind: "customer", roles: [] },
      requestId: "req-1",
      headers: options.headers ?? {},
    },
  } as never) as Promise<Response>;
}

describe("public checkout routes — route inventory", () => {
  it("preserves an unrelated business rule conflict", async () => {
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(rawAdmin, "session-a");
    vi.spyOn(rawAdmin.publicReads.checkout, "complete").mockResolvedValue({
      status: 409,
      body: { code: "BUSINESS_RULE", message: "Checkout session is failed" },
    });
    expect(await admin.complete(checkoutId, { sessionRef, idempotencyKey: "key-1" })).toMatchObject(
      {
        status: 409,
        body: { code: "BUSINESS_RULE", message: "Checkout session is failed" },
      },
    );
  });
  it("preserves an empty shortage list", async () => {
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(rawAdmin, "session-a");
    vi.spyOn(rawAdmin.publicReads.stockValidation, "validate").mockResolvedValue({
      valid: false,
      reason: "short",
    });
    expect(await admin.complete(checkoutId, { sessionRef, idempotencyKey: "key-1" })).toMatchObject(
      {
        status: 409,
        body: { code: "OUT_OF_STOCK", lines: [] },
      },
    );
  });
  it("keeps the discounts-changed prefix while coding the conflict", async () => {
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(rawAdmin, "session-a");
    vi.spyOn(rawAdmin.publicReads.checkout, "complete").mockResolvedValue({
      status: 409,
      body: { code: "BUSINESS_RULE", message: "DISCOUNTS_CHANGED: review" },
    });
    const response = await admin.complete(checkoutId, { sessionRef, idempotencyKey: "key-1" });
    expect(response).toMatchObject({
      status: 409,
      body: { code: "DISCOUNTS_CHANGED", message: "DISCOUNTS_CHANGED: review" },
    });
  });
  it("returns every shortage on the guest 409 and preserves old client matching", async () => {
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-a",
      "a@example.com",
    );
    const lines = [
      { productId: "p1", variantId: null, title: null, requested: 2, available: 1 },
      { productId: "p2", variantId: null, title: null, requested: 3, available: 0 },
    ];
    vi.spyOn(rawAdmin.publicReads.stockValidation, "validate").mockResolvedValue({
      valid: false,
      reason: "first",
      lines,
    });
    const response = await admin.complete(checkoutId, { sessionRef, idempotencyKey: "key-1" });
    expect(response).toMatchObject({
      status: 409,
      body: { code: "OUT_OF_STOCK", message: "OUT_OF_STOCK: first", lines },
    });
    const body = response.body as { code: string; message: string };
    expect(body.code === "OUT_OF_STOCK").toBe(true);
    expect(body.message.startsWith("OUT_OF_STOCK:")).toBe(true);
    expect((await admin.get(checkoutId, sessionRef)).body).toMatchObject({ orderRef: null });
  });
  it("shows payment initiation only as a boolean to the owned checkout", async () => {
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-a",
      "a@example.com",
    );
    const before = await admin.get(checkoutId, sessionRef);
    expect(before.body).toMatchObject({ paymentInitiated: false });
    const completed = await admin.complete(checkoutId, { sessionRef, idempotencyKey: "key-1" });
    expect(completed.status).toBe(200);
    const session = (
      await rawAdmin.publicReads.checkout.get({
        tenantId: "tenant-local",
        checkoutSessionId: checkoutId,
      })
    ).body as CheckoutSession;
    session.attachPaymentIntent("private-payment-ref");
    const after = await admin.get(checkoutId, sessionRef);
    expect(after.body).toMatchObject({ paymentInitiated: true });
    expect(JSON.stringify(after.body)).not.toContain("private-payment-ref");
    expect(await admin.get(checkoutId, "foreign")).toMatchObject({ status: 404 });
  });
  it("reports initiation only after a placed COD checkout has an intent", async () => {
    const rawAdmin = buildAdmin({ enabledMethods: () => Promise.resolve(["stripe", "cod"]) });
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-cod",
      "cod@example.com",
    );
    unwrap(
      await admin.paymentSelection(checkoutId, {
        sessionRef,
        paymentMethodRef: "cod",
        provider: "cod",
      }),
      "select COD",
    );
    const completed = unwrap<PublicCheckoutSessionDto>(
      await admin.complete(checkoutId, { sessionRef, idempotencyKey: "key-cod" }),
      "complete COD",
    );
    expect(completed.status).toBe("completed");
    expect(completed.orderRef).toBeTruthy();
    const session = (
      await rawAdmin.publicReads.checkout.get({
        tenantId: "tenant-local",
        checkoutSessionId: checkoutId,
      })
    ).body as CheckoutSession;
    expect(session.paymentSelection?.provider).toBe("cod");
    expect(session.paymentIntentRef).toBeUndefined();
    const before = await admin.get(checkoutId, sessionRef);
    expect(before.body).toMatchObject({
      status: "completed",
      orderRef: completed.orderRef,
      paymentInitiated: false,
    });
    session.attachPaymentIntent("private-cod-ref");
    const after = await admin.get(checkoutId, sessionRef);
    expect(after.body).toMatchObject({
      status: "completed",
      orderRef: completed.orderRef,
      paymentInitiated: true,
    });
    expect(JSON.stringify(after.body)).not.toContain("private-cod-ref");
    expect(await admin.get(checkoutId, "foreign")).toEqual(await admin.get("missing", "foreign"));
  });
  it("exposes exactly the 17 guest-completable routes, all public", () => {
    const admin = routesFor(buildAdmin());
    const paths = admin.routes.map((r) => `${r.method} ${r.path}`).sort();

    expect(paths).toEqual(
      [
        "POST /public/checkouts",
        "GET /public/checkouts/:checkoutSessionId",
        "POST /public/checkouts/:checkoutSessionId/items",
        "POST /public/checkouts/:checkoutSessionId/billing-address",
        "POST /public/checkouts/:checkoutSessionId/shipping-address",
        "POST /public/checkouts/:checkoutSessionId/contact",
        "POST /public/checkouts/:checkoutSessionId/shipping-quote",
        "POST /public/checkouts/:checkoutSessionId/shipping-selection",
        "POST /public/checkouts/:checkoutSessionId/tax",
        "POST /public/checkouts/:checkoutSessionId/payment-selection",
        "POST /public/checkouts/:checkoutSessionId/recalculate",
        "POST /public/checkouts/:checkoutSessionId/complete",
        "GET /public/checkouts/:checkoutSessionId/payment-intent-request",
        // WP-13: which methods the merchant offers, and opening payment for the selected one.
        "GET /public/payment-methods",
        "POST /public/checkouts/:checkoutSessionId/payment",
        // Phase 2: a shopper enters and removes discount codes.
        "POST /public/checkouts/:checkoutSessionId/discount-codes",
        "DELETE /public/checkouts/:checkoutSessionId/discount-codes/:code",
      ].sort(),
    );
    expect(admin.routes.every((r) => r.public === true)).toBe(true);
    // validate / promotion / lock / expire / fail / order-draft must never appear here.
    expect(
      admin.routes.some((r) =>
        ["validate", "promotion", "lock", "expire", "fail", "order-draft"].some((excluded) =>
          r.path.includes(excluded),
        ),
      ),
    ).toBe(false);
  });
});

describe("public checkout routes — full guest lifecycle", () => {
  it("start → items → addresses → shipping → tax → payment → recalculate → payment-intent-request", async () => {
    const rawAdmin = buildAdmin();
    const product = await seedProduct(rawAdmin, 1999);
    const admin = routesFor(rawAdmin);
    const sessionRef = "session-guest";

    const cart = unwrap<{ id: string }>(await admin.createCart(sessionRef), "create cart");
    await admin.addCartItem(cart.id, sessionRef, product.productId, 2);

    const started = unwrap<PublicCheckoutSessionDto>(
      await admin.start({ sessionRef, cartRef: cart.id, currency: "USD" }),
      "start checkout",
    );
    expect(started.status).toBe("started");
    expect(started.items).toEqual([]);
    expect(started.totals).toBeNull();

    const fetched = unwrap<PublicCheckoutSessionDto>(
      await admin.get(started.id, sessionRef),
      "get checkout",
    );
    expect(fetched.id).toBe(started.id);

    const withItems = unwrap<PublicCheckoutSessionDto>(
      await admin.items(started.id, { sessionRef, cartId: cart.id }),
      "load items",
    );
    expect(withItems.items).toEqual([
      {
        productId: product.productId,
        // Plan 2A: the variant snapshot copied from the Cart line.
        variantId: product.variantId,
        sku: "P-1-STD",
        title: "Product P-1",
        variantTitle: null,
        quantity: 2,
        unitPriceAmountMinor: 1999,
        imageUrl: null,
      },
    ]);

    await admin.billingAddress(started.id, { sessionRef, ...address });
    const withShippingAddress = unwrap<PublicCheckoutSessionDto>(
      await admin.shippingAddress(started.id, { sessionRef, ...address }),
      "set shipping address",
    );
    // Plan 3A: the DTO now always carries the recipient keys; null when none were given. Plan 3C: so does the province.
    expect(withShippingAddress.billingAddress).toEqual({
      ...address,
      name: null,
      phone: null,
      province: null,
    });
    expect(withShippingAddress.shippingAddress).toEqual({
      ...address,
      name: null,
      phone: null,
      province: null,
    });

    const quoted = unwrap<{ quotes: readonly { method: string; rateAmountMinor: number }[] }>(
      await admin.shippingQuote(started.id, { sessionRef }),
      "shipping quote",
    );
    expect(quoted.quotes).toContainEqual({
      method: "standard",
      name: "Standard",
      rateAmountMinor: 500,
    });

    const withShipping = unwrap<PublicCheckoutSessionDto>(
      await admin.shippingSelection(started.id, { sessionRef, method: "standard" }),
      "select shipping",
    );
    expect(withShipping.selectedShippingMethod).toBe("standard");

    const taxed = unwrap<{ taxMinor: number }>(await admin.tax(started.id, { sessionRef }), "tax");
    // Plan 3C: the offline stub collects no tax (the real adapter reads the shop's tax settings).
    expect(taxed.taxMinor).toBe(0);

    const withPayment = unwrap<PublicCheckoutSessionDto>(
      await admin.paymentSelection(started.id, {
        sessionRef,
        paymentMethodRef: "pm_1",
        provider: "stripe",
      }),
      "select payment",
    );
    expect(withPayment.status).toBe("started");

    const recalculated = unwrap<PublicCheckoutSessionDto>(
      await admin.recalculate(started.id, { sessionRef }),
      "recalculate",
    );
    expect(recalculated.totals).toEqual({
      subtotalMinor: 3998,
      shippingMinor: 500,
      taxMinor: 0,
      grandTotalMinor: 4498,
      taxIncluded: true,
      shippingName: "Standard",
      discountMinor: 0,
      shippingDiscountMinor: 0,
    });

    const paymentIntent = unwrap<{ amountMinor: number; currency: string; provider: string }>(
      await admin.paymentIntentRequest(started.id, sessionRef),
      "payment intent request",
    );
    expect(paymentIntent.amountMinor).toBe(4498);
    expect(paymentIntent.currency).toBe("USD");
    expect(paymentIntent.provider).toBe("stripe");
  });

  /**
   * WP-1 (G-52): the pre-WP-1 version of this test asserted `complete()` REJECTED for a guest — the
   * documented C-2 limitation. Guest checkout now completes: the adapter resolves a guest customer
   * from the session's contact email and the order is placed against it.
   */
  it("complete() succeeds for a guest: an order exists, attached to a guest customer resolved from the contact email", async () => {
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-guest-complete",
      "guest@example.com",
    );

    const completed = unwrap<PublicCheckoutSessionDto>(
      await admin.complete(checkoutId, { sessionRef, idempotencyKey: "idem-1" }),
      "complete",
    );

    expect(completed.status).toBe("completed");
    expect(completed.orderRef).not.toBeNull();
    const order = await orderOf(rawAdmin, completed.orderRef as string);
    const customer = await customerOf(rawAdmin, order.customerRef);
    expect(customer.isGuest).toBe(true);
    expect(customer.email.value).toBe("guest@example.com");
    expect(customer.consents).toHaveLength(0);
  });

  it("a returning guest reusing the same email attaches to the same customer id", async () => {
    const rawAdmin = buildAdmin();
    const first = await readyGuestCheckout(rawAdmin, "session-return-1", "again@example.com");
    const second = await readyGuestCheckout(rawAdmin, "session-return-2", "AGAIN@example.com");

    const a = unwrap<PublicCheckoutSessionDto>(
      await first.admin.complete(first.checkoutId, {
        sessionRef: first.sessionRef,
        idempotencyKey: "idem-a",
      }),
      "complete first",
    );
    const b = unwrap<PublicCheckoutSessionDto>(
      await second.admin.complete(second.checkoutId, {
        sessionRef: second.sessionRef,
        idempotencyKey: "idem-b",
      }),
      "complete second",
    );

    const orderA = await orderOf(rawAdmin, a.orderRef as string);
    const orderB = await orderOf(rawAdmin, b.orderRef as string);
    expect(a.orderRef).not.toBe(b.orderRef);
    expect(orderB.customerRef).toBe(orderA.customerRef);
  });

  it("complete() without a contact email fails as a ValidationError, which the transport maps to 422 — not a 500", async () => {
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-no-email",
    );

    const attempt = admin.complete(checkoutId, { sessionRef, idempotencyKey: "idem-1" });

    await expect(attempt).rejects.toBeInstanceOf(ValidationError);
    const thrown = await attempt.catch((error: unknown) => error);
    expect(mapError(thrown).status).toBe(422);
    // ...and no order was created for the failed attempt.
    const fetched = unwrap<PublicCheckoutSessionDto>(
      await admin.get(checkoutId, sessionRef),
      "get checkout",
    );
    expect(fetched.status).toBe("started");
    expect(fetched.orderRef).toBeNull();
  });
});

/**
 * T1.8 — the security half of the WP-1 decision. Resolving a guest's email to an EXISTING customer
 * attaches the order to that customer; it must never confer session access to it. The guest still
 * has no customer identity, and no route starts answering as that customer. The transport-level
 * half of this (the real pipeline's anonymous, tenant-bound principal, ADR-0015) is in
 * `guest-checkout.e2e.test.ts`.
 */
describe("public checkout routes — recipient name and phone (Plan 3A)", () => {
  it("returns the name and phone on the caller's own session, and null when none were given", async () => {
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-recipient",
    );

    // The base fixture address carries neither: both come back null.
    const plain = unwrap<PublicCheckoutSessionDto>(
      await admin.get(checkoutId, sessionRef),
      "get checkout",
    );
    expect(plain.shippingAddress).toMatchObject({ name: null, phone: null });

    const withRecipient = unwrap<PublicCheckoutSessionDto>(
      await admin.shippingAddress(checkoutId, {
        sessionRef,
        ...address,
        name: "Mona Ali",
        phone: "٠١٠ ١٢٣٤ ٥٦٧٨",
        postalCode: "",
      }),
      "shipping address",
    );
    expect(withRecipient.shippingAddress).toMatchObject({
      name: "Mona Ali",
      phone: "01012345678",
      postalCode: "",
    });
    const reread = unwrap<PublicCheckoutSessionDto>(
      await admin.get(checkoutId, sessionRef),
      "get checkout",
    );
    expect(reread.shippingAddress).toMatchObject({ name: "Mona Ali", phone: "01012345678" });
  });

  it("accepts an address with no postalCode key at all", async () => {
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(rawAdmin, "session-no-zip");
    const { postalCode: _omitted, ...withoutPostalCode } = address;

    const response = await admin.shippingAddress(checkoutId, { sessionRef, ...withoutPostalCode });

    expect(
      unwrap<PublicCheckoutSessionDto>(response, "shipping address").shippingAddress,
    ).toMatchObject({ postalCode: "" });
  });

  it("refuses a malformed phone with a 422 that names the field", async () => {
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-bad-phone",
    );

    const response = await admin.shippingAddress(checkoutId, {
      sessionRef,
      ...address,
      phone: "12ab",
    });

    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).toContain("phone");
  });
});

describe("public checkout routes — a guest cannot escalate through a registered customer's email (T1.8)", () => {
  const VICTIM = { email: "victim@example.com", name: "Vera Victim", password: "correct-horse" };

  async function registerVictim(rawAdmin: WiredAdmin): Promise<string> {
    const registered = (await callAuth(rawAdmin, "POST", "/public/auth/register", {
      body: VICTIM,
    })) as Response;
    if (registered.status < 200 || registered.status >= 300) {
      throw new Error(`register failed (${registered.status}): ${JSON.stringify(registered.body)}`);
    }
    const found = await rawAdmin.publicReads.customers.listCustomers({
      tenantId: "tenant-local",
      search: VICTIM.email,
    });
    const items = (found.body as { items: readonly Customer[] }).items;
    const id = items[0]?.id.toString();
    if (id === undefined) throw new Error("victim was not registered");
    return id;
  }

  it("the order attaches to the victim, but the guest session gains no identity and every customer-scoped route stays 401", async () => {
    const rawAdmin = buildAdmin();
    const victimId = await registerVictim(rawAdmin);
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-attacker",
      VICTIM.email,
    );

    const completed = unwrap<PublicCheckoutSessionDto>(
      await admin.complete(checkoutId, { sessionRef, idempotencyKey: "idem-1" }),
      "complete",
    );

    // Attached to the existing customer — and the registered customer was not touched.
    const order = await orderOf(rawAdmin, completed.orderRef as string);
    expect(order.customerRef).toBe(victimId);
    const victim = await customerOf(rawAdmin, victimId);
    expect(victim.isGuest).toBe(false);
    expect(victim.name).toBe(VICTIM.name);

    // The guest checkout session itself still has no customer identity.
    const session = (
      await rawAdmin.publicReads.checkout.get({
        tenantId: "tenant-local",
        checkoutSessionId: checkoutId,
      })
    ).body as CheckoutSession;
    expect(session.customerRef).toBeUndefined();
    expect(session.isGuest).toBe(true);

    // Every way of presenting itself as that customer is still refused.
    const attempts: Record<string, string>[] = [
      { "x-cart-session": sessionRef },
      { "x-customer-session": sessionRef },
      { "x-customer-session": checkoutId },
      { "x-customer-session": completed.orderRef as string },
      { "x-customer-session": victimId },
      { "x-customer-session": VICTIM.email },
    ];
    for (const headers of attempts) {
      const me = await callAuth(rawAdmin, "GET", "/public/auth/me", { headers });
      expect(me.status).toBe(401);
    }
    // Customer-scoped surfaces beyond /me are equally closed to that session.
    for (const [routes, path] of [
      [publicLoyaltyRoutes(rawAdmin), "/public/loyalty/accounts/me"],
      [publicWishlistRoutes(rawAdmin), "/public/wishlists/me"],
    ] as const) {
      const route = byPathAndMethod(routes, "GET", path);
      const response = (await route.handle({
        body: undefined,
        params: {},
        query: {},
        context: publicContext(sessionRef),
      } as never)) as Response;
      expect(response.status).toBe(401);
    }
  });

  it("nothing on the completed session's wire shape exposes the victim's customer id, name or history", async () => {
    const rawAdmin = buildAdmin();
    const victimId = await registerVictim(rawAdmin);
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-attacker-2",
      VICTIM.email,
    );

    const completed = await admin.complete(checkoutId, { sessionRef, idempotencyKey: "idem-1" });
    const fetched = await admin.get(checkoutId, sessionRef);

    for (const response of [completed, fetched]) {
      const wire = JSON.stringify(response.body);
      expect(wire).not.toContain(victimId);
      expect(wire).not.toContain(VICTIM.name);
      expect(Object.keys(response.body as object)).not.toContain("customerRef");
    }
  });

  it("knowing the victim's email grants no access to their checkout sessions — ownership stays sessionRef-based", async () => {
    const rawAdmin = buildAdmin();
    await registerVictim(rawAdmin);
    const victimCheckout = await readyGuestCheckout(rawAdmin, "session-victim", VICTIM.email);
    const attacker = await readyGuestCheckout(rawAdmin, "session-attacker-3", VICTIM.email);

    expect((await attacker.admin.get(victimCheckout.checkoutId, attacker.sessionRef)).status).toBe(
      404,
    );
  });
});

describe("public checkout routes — ownership", () => {
  async function startedSession(admin: WiredAdmin, sessionRef: string): Promise<string> {
    const routes = routesFor(admin);
    const cart = unwrap<{ id: string }>(await routes.createCart(sessionRef), "create cart");
    const started = unwrap<PublicCheckoutSessionDto>(
      await routes.start({ sessionRef, cartRef: cart.id, currency: "USD" }),
      "start checkout",
    );
    return started.id;
  }

  it("session B cannot read session A's checkout — resolves to 404, not 403", async () => {
    const rawAdmin = buildAdmin();
    const checkoutSessionId = await startedSession(rawAdmin, "session-a");
    const admin = routesFor(rawAdmin);

    const response = await admin.get(checkoutSessionId, "session-b");

    expect(response.status).toBe(404);
  });

  it("session B cannot mutate session A's checkout — every write route 404s", async () => {
    const rawAdmin = buildAdmin();
    const checkoutSessionId = await startedSession(rawAdmin, "session-a");
    const admin = routesFor(rawAdmin);

    const results = await Promise.all([
      admin.items(checkoutSessionId, { sessionRef: "session-b", cartId: "any" }),
      admin.billingAddress(checkoutSessionId, { sessionRef: "session-b", ...address }),
      admin.shippingAddress(checkoutSessionId, { sessionRef: "session-b", ...address }),
      admin.contact(checkoutSessionId, { sessionRef: "session-b", email: "a@example.com" }),
      admin.shippingQuote(checkoutSessionId, { sessionRef: "session-b" }),
      admin.shippingSelection(checkoutSessionId, { sessionRef: "session-b", method: "standard" }),
      admin.tax(checkoutSessionId, { sessionRef: "session-b" }),
      admin.paymentSelection(checkoutSessionId, {
        sessionRef: "session-b",
        paymentMethodRef: "pm_1",
        provider: "stripe",
      }),
      admin.recalculate(checkoutSessionId, { sessionRef: "session-b" }),
      admin.complete(checkoutSessionId, { sessionRef: "session-b", idempotencyKey: "idem-1" }),
    ]);

    for (const result of results) {
      expect(result.status).toBe(404);
    }
  });

  it("an unknown checkoutSessionId and a cross-owned id return byte-identical 404 envelopes", async () => {
    const rawAdmin = buildAdmin();
    const checkoutSessionId = await startedSession(rawAdmin, "session-a");
    const admin = routesFor(rawAdmin);

    const unknown = await admin.get("no-such-session", "session-b");
    const crossOwned = await admin.get(checkoutSessionId, "session-b");

    expect(unknown.status).toBe(404);
    expect(crossOwned.status).toBe(404);
    expect(JSON.stringify(unknown.body)).toBe(JSON.stringify(crossOwned.body));
  });

  it("a cart owned by another session cannot be loaded into the caller's checkout session", async () => {
    const rawAdmin = buildAdmin();
    const product = await seedProduct(rawAdmin, 500);
    const admin = routesFor(rawAdmin);
    const victimCart = unwrap<{ id: string }>(
      await admin.createCart("session-victim"),
      "victim cart",
    );
    await admin.addCartItem(victimCart.id, "session-victim", product.productId, 1);
    const attackerCart = unwrap<{ id: string }>(
      await admin.createCart("session-attacker"),
      "attacker cart",
    );
    const started = unwrap<PublicCheckoutSessionDto>(
      await admin.start({
        sessionRef: "session-attacker",
        cartRef: attackerCart.id,
        currency: "USD",
      }),
      "start checkout",
    );

    const response = await admin.items(started.id, {
      sessionRef: "session-attacker",
      cartId: victimCart.id,
    });

    expect(response.status).toBe(404);
  });
});

describe("public checkout routes — sessionRef is required", () => {
  it("GET without a sessionRef (header or query) rejects", async () => {
    const rawAdmin = buildAdmin();
    const checkoutSessionId = await (async () => {
      const admin = routesFor(rawAdmin);
      const cart = unwrap<{ id: string }>(await admin.createCart("session-a"), "create cart");
      const started = unwrap<PublicCheckoutSessionDto>(
        await admin.start({ sessionRef: "session-a", cartRef: cart.id, currency: "USD" }),
        "start checkout",
      );
      return started.id;
    })();
    const admin = routesFor(rawAdmin);

    await expect(admin.get(checkoutSessionId, undefined)).rejects.toThrow();
  });

  it("the sessionRefOnlyBody-backed schema (e.g. tax) rejects a body with no sessionRef", () => {
    const admin = routesFor(buildAdmin());
    const schema = admin.schemaOf("POST", "/public/checkouts/:checkoutSessionId/tax");

    const result = schema?.safeParse({}) as { success: boolean } | undefined;

    expect(result?.success).toBe(false);
  });
});

describe("public checkout routes — no forged amounts or spoofed identity (.strict())", () => {
  it("POST /public/checkouts rejects a body carrying customerRef", () => {
    const admin = routesFor(buildAdmin());
    const schema = admin.schemaOf("POST", "/public/checkouts");

    const result = schema?.safeParse({
      sessionRef: "session-a",
      cartRef: "cart-1",
      currency: "USD",
      customerRef: "someone-elses-customer-id",
    }) as { success: boolean } | undefined;

    expect(result?.success).toBe(false);
  });

  it("POST /public/checkouts still accepts the legitimate guest shape", () => {
    const admin = routesFor(buildAdmin());
    const schema = admin.schemaOf("POST", "/public/checkouts");

    const result = schema?.safeParse({
      sessionRef: "session-a",
      cartRef: "cart-1",
      currency: "USD",
    }) as { success: boolean } | undefined;

    expect(result?.success).toBe(true);
  });

  it("items rejects a body carrying line items or prices", () => {
    const admin = routesFor(buildAdmin());
    const schema = admin.schemaOf("POST", "/public/checkouts/:checkoutSessionId/items");

    const result = schema?.safeParse({
      sessionRef: "session-a",
      cartId: "cart-1",
      items: [{ productId: "p1", quantity: 1, unitPriceAmountMinor: 1, currency: "USD" }],
    }) as { success: boolean } | undefined;

    expect(result?.success).toBe(false);
  });

  it("shipping-selection rejects a body carrying rateAmountMinor", () => {
    const admin = routesFor(buildAdmin());
    const schema = admin.schemaOf(
      "POST",
      "/public/checkouts/:checkoutSessionId/shipping-selection",
    );

    const result = schema?.safeParse({
      sessionRef: "session-a",
      method: "standard",
      rateAmountMinor: 1,
    }) as { success: boolean } | undefined;

    expect(result?.success).toBe(false);
  });

  it("shipping-selection still accepts the legitimate shape (method only)", () => {
    const admin = routesFor(buildAdmin());
    const schema = admin.schemaOf(
      "POST",
      "/public/checkouts/:checkoutSessionId/shipping-selection",
    );

    const result = schema?.safeParse({ sessionRef: "session-a", method: "standard" }) as
      { success: boolean } | undefined;

    expect(result?.success).toBe(true);
  });
});

describe("public checkout routes — DTO boundary", () => {
  it("never puts aggregate internals or sessionRef on the wire", async () => {
    const rawAdmin = buildAdmin();
    const admin = routesFor(rawAdmin);
    const cart = unwrap<{ id: string }>(await admin.createCart("session-1"), "create cart");
    const started = unwrap<PublicCheckoutSessionDto>(
      await admin.start({ sessionRef: "session-1", cartRef: cart.id, currency: "USD" }),
      "start checkout",
    );

    const serialized = JSON.stringify(await admin.get(started.id, "session-1"));

    for (const leak of ["props", "_id", "_domainEvents", "_version", "sessionRef"]) {
      expect(serialized).not.toContain(leak);
    }
  });

  it("returns 404 for a checkout session that doesn't exist", async () => {
    const admin = routesFor(buildAdmin());

    const response = await admin.get("missing-session", "any-session");

    expect(response.status).toBe(404);
  });
});

describe("the order number on the public session (thank-you page)", () => {
  it("is null while no order exists, and the number of the placed order once complete()/get() run", async () => {
    expect.hasAssertions();
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-number",
      "number@example.com",
    );
    const before = unwrap<PublicCheckoutSessionDto>(
      await admin.get(checkoutId, sessionRef),
      "get before",
    );
    expect(before.orderRef).toBeNull();
    expect(before.orderNumber).toBeNull();

    const completed = unwrap<PublicCheckoutSessionDto>(
      await admin.complete(checkoutId, { sessionRef, idempotencyKey: "idem-number" }),
      "complete",
    );
    const order = await orderOf(rawAdmin, completed.orderRef as string);
    expect(order.orderNumber.value).toMatch(/^\d+$/);
    expect(completed.orderNumber).toBe(order.orderNumber.value);

    // A reload (the thank-you page's own read) gets the same number.
    const reloaded = unwrap<PublicCheckoutSessionDto>(
      await admin.get(checkoutId, sessionRef),
      "get after",
    );
    expect(reloaded.orderNumber).toBe(order.orderNumber.value);
  });

  it("another shopper's session gets the uniform 404 and no number or order id leaks", async () => {
    expect.hasAssertions();
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-owner",
      "owner@example.com",
    );
    const completed = unwrap<PublicCheckoutSessionDto>(
      await admin.complete(checkoutId, { sessionRef, idempotencyKey: "idem-owner" }),
      "complete",
    );
    const orderNumber = completed.orderNumber as string;

    const foreign = await admin.get(checkoutId, "session-other");
    const unknown = await admin.get("no-such-session", "session-other");
    expect(foreign.status).toBe(404);
    expect(JSON.stringify(foreign.body)).toBe(JSON.stringify(unknown.body));
    expect(JSON.stringify(foreign.body)).not.toContain(orderNumber);
    expect(JSON.stringify(foreign.body)).not.toContain(completed.orderRef as string);
  });

  it("another tenant's request for the same ids gets the 404 too (the read is tenant scoped)", async () => {
    expect.hasAssertions();
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-tenant",
      "tenant@example.com",
    );
    unwrap(
      await admin.complete(checkoutId, { sessionRef, idempotencyKey: "idem-tenant" }),
      "complete",
    );

    const response = (await byPathAndMethod(
      admin.routes,
      "GET",
      "/public/checkouts/:checkoutSessionId",
    ).handle({
      body: undefined,
      params: { checkoutSessionId: checkoutId },
      query: {},
      context: { ...publicContext(sessionRef), tenantId: "tenant-other" },
    } as never)) as Response;

    expect(response.status).toBe(404);
  });

  it("the closure is tenant scoped and returns null for an order the tenant does not have", async () => {
    expect.hasAssertions();
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-closure",
      "closure@example.com",
    );
    const completed = unwrap<PublicCheckoutSessionDto>(
      await admin.complete(checkoutId, { sessionRef, idempotencyKey: "idem-closure" }),
      "complete",
    );
    const orderId = completed.orderRef as string;
    expect(await rawAdmin.publicReads.orderNumberOf("tenant-local", orderId)).toBe(
      completed.orderNumber,
    );
    expect(await rawAdmin.publicReads.orderNumberOf("tenant-other", orderId)).toBeNull();
    expect(await rawAdmin.publicReads.orderNumberOf("tenant-local", "no-such-order")).toBeNull();
  });

  it("a WiredAdmin without the closure (a partial unit-test wiring) yields null, never a failure", async () => {
    expect.hasAssertions();
    const rawAdmin = buildAdmin();
    const { admin, checkoutId, sessionRef } = await readyGuestCheckout(
      rawAdmin,
      "session-partial",
      "partial@example.com",
    );
    unwrap(
      await admin.complete(checkoutId, { sessionRef, idempotencyKey: "idem-partial" }),
      "complete",
    );

    const partial = {
      ...rawAdmin,
      publicReads: { ...rawAdmin.publicReads, orderNumberOf: undefined },
    } as unknown as WiredAdmin;
    const response = await routesFor(partial).get(checkoutId, sessionRef);

    expect(response.status).toBe(200);
    expect((response.body as PublicCheckoutSessionDto).orderRef).not.toBeNull();
    expect((response.body as PublicCheckoutSessionDto).orderNumber).toBeNull();
  });
});

describe("public checkout routes — pictures only on reads", () => {
  it("step and completion answers skip the product and picture reads; GET still does them", async () => {
    expect.hasAssertions();
    const rawAdmin = buildAdmin();
    const sessionRef = "session-00000000-0000-4000-8000-000000000002";
    const { admin, checkoutId } = await readyGuestCheckout(rawAdmin, sessionRef, "a@example.test");
    const getByIds = vi.spyOn(rawAdmin.publicReads.products, "getByIds");

    const contact = unwrap<PublicCheckoutSessionDto>(
      await admin.contact(checkoutId, { sessionRef, email: "b@example.test" }),
      "contact",
    );
    const recalculated = unwrap<PublicCheckoutSessionDto>(
      await admin.recalculate(checkoutId, { sessionRef }),
      "recalculate",
    );
    const completed = unwrap<PublicCheckoutSessionDto>(
      await admin.complete(checkoutId, {
        sessionRef,
        idempotencyKey: "key-00000000-0000-4000-8000-000000000003",
      }),
      "complete",
    );

    expect(getByIds).not.toHaveBeenCalled();
    for (const body of [contact, recalculated, completed]) {
      expect(body.items).toHaveLength(1);
      expect(body.items[0]?.imageUrl).toBeNull();
    }
    expect(recalculated.totals).not.toBeNull();

    unwrap(await admin.get(checkoutId, sessionRef), "get checkout");
    expect(getByIds).toHaveBeenCalledTimes(1);
  });
});

describe("public checkout routes — the cart is bound to the checkout (SF-1 A1)", () => {
  const SESSION_A = "session-00000000-0000-4000-8000-0000000000a1";
  const SESSION_B = "session-00000000-0000-4000-8000-0000000000b1";

  /** Settings that hold a shop line limit, without touching the stored settings. */
  async function withLineLimit(rawAdmin: WiredAdmin, limit: number | null): Promise<void> {
    const real = await rawAdmin.publicReads.checkout.getPublicSettings({
      tenantId: "tenant-local",
    });
    vi.spyOn(rawAdmin.publicReads.checkout, "getPublicSettings").mockResolvedValue({
      status: 200,
      body: { ...(real.body as object), cartLineLimit: limit },
    });
  }

  async function newCart(
    rawAdmin: WiredAdmin,
    sessionRef: string,
    product: SeededProduct,
    quantity: number,
  ): Promise<string> {
    const routes = routesFor(rawAdmin);
    const cart = unwrap<{ id: string }>(await routes.createCart(sessionRef), "create cart");
    if (quantity > 0) {
      unwrap(await routes.addCartItem(cart.id, sessionRef, product.productId, quantity), "add");
    }
    return cart.id;
  }

  function startIn(rawAdmin: WiredAdmin, tenantId: string, body: unknown): Promise<Response> {
    return byPathAndMethod(publicCheckoutRoutes(rawAdmin), "POST", "/public/checkouts").handle({
      body,
      params: {},
      query: {},
      context: { ...publicContext(), tenantId },
    } as never) as Promise<Response>;
  }

  async function orderCount(rawAdmin: WiredAdmin): Promise<number> {
    const orders = await rawAdmin.orders.listOrders(staff, { tenantId: "tenant-local", first: 50 });
    return (orders.body as { items: unknown[] }).items.length;
  }

  const notFoundEnvelope = async (rawAdmin: WiredAdmin) =>
    JSON.stringify((await routesFor(rawAdmin).get("no-such-session", SESSION_B)).body);

  describe("cart read infrastructure failures", () => {
    it.each(["start", "items"] as const)(
      "propagates returned 503 on %s without a write",
      async (path) => {
        const rawAdmin = buildAdmin();
        const product = await seedProduct(rawAdmin, 1999);
        const cartId = await newCart(rawAdmin, SESSION_A, product, 1);
        const routes = routesFor(rawAdmin);
        const session = unwrap<PublicCheckoutSessionDto>(
          await routes.start({ sessionRef: SESSION_A, cartRef: cartId, currency: "USD" }),
          "start",
        );
        const write = vi.spyOn(
          rawAdmin.publicReads.checkout,
          path === "start" ? "start" : "loadItems",
        );
        const read = vi.spyOn(rawAdmin.publicReads.cart, "get").mockResolvedValue({
          status: 503,
          body: { message: "private-sentinel" },
        });
        const attempt =
          path === "start"
            ? routes.start({ sessionRef: SESSION_A, cartRef: cartId, currency: "USD" })
            : routes.items(session.id, { sessionRef: SESSION_A, cartId });
        const error = await attempt.catch((err: unknown) => err);
        expect(error).toBeInstanceOf(Error);
        expect(mapError(error).status).toBe(500);
        expect(JSON.stringify(mapError(error))).not.toContain("private-sentinel");
        expect(write).not.toHaveBeenCalled();
        expect(read).toHaveBeenCalledTimes(1);
      },
    );

    it.each(["start", "items"] as const)(
      "propagates thrown reads on %s without a write",
      async (path) => {
        const rawAdmin = buildAdmin();
        const product = await seedProduct(rawAdmin, 1999);
        const cartId = await newCart(rawAdmin, SESSION_A, product, 1);
        const routes = routesFor(rawAdmin);
        const session = unwrap<PublicCheckoutSessionDto>(
          await routes.start({ sessionRef: SESSION_A, cartRef: cartId, currency: "USD" }),
          "start",
        );
        const write = vi.spyOn(
          rawAdmin.publicReads.checkout,
          path === "start" ? "start" : "loadItems",
        );
        vi.spyOn(rawAdmin.publicReads.cart, "get").mockRejectedValue(new Error("private-sentinel"));
        const attempt =
          path === "start"
            ? routes.start({ sessionRef: SESSION_A, cartRef: cartId, currency: "USD" })
            : routes.items(session.id, { sessionRef: SESSION_A, cartId });
        const error = await attempt.catch((err: unknown) => err);
        expect(error).toBeInstanceOf(Error);
        expect(mapError(error).status).toBe(500);
        expect(JSON.stringify(mapError(error))).not.toContain("private-sentinel");
        expect(write).not.toHaveBeenCalled();
      },
    );
  });

  describe("start", () => {
    it("an unknown cart is the uniform checkout 404, with no shop limit set", async () => {
      expect.hasAssertions();
      const rawAdmin = buildAdmin();
      const response = await routesFor(rawAdmin).start({
        sessionRef: SESSION_A,
        cartRef: "00000000-0000-4000-8000-0000000000ff",
        currency: "USD",
      });
      expect(response.status).toBe(404);
      expect(JSON.stringify(response.body)).toBe(await notFoundEnvelope(rawAdmin));
    });

    it("another session's cart is the same 404, whether a shop limit is off or on", async () => {
      expect.hasAssertions();
      const rawAdmin = buildAdmin();
      const product = await seedProduct(rawAdmin, 1999);
      const victimCart = await newCart(rawAdmin, SESSION_A, product, 5);
      const routes = routesFor(rawAdmin);
      const off = await routes.start({
        sessionRef: SESSION_B,
        cartRef: victimCart,
        currency: "USD",
      });
      expect(off.status).toBe(404);
      expect(JSON.stringify(off.body)).toBe(await notFoundEnvelope(rawAdmin));
      await withLineLimit(rawAdmin, 3);
      const on = await routes.start({
        sessionRef: SESSION_B,
        cartRef: victimCart,
        currency: "USD",
      });
      expect(on.status).toBe(404);
      expect(JSON.stringify(on.body)).toBe(JSON.stringify(off.body));
    });

    it("another tenant's cart is the same 404", async () => {
      expect.hasAssertions();
      const rawAdmin = buildAdmin();
      const product = await seedProduct(rawAdmin, 1999);
      const cartId = await newCart(rawAdmin, SESSION_A, product, 1);
      const response = await startIn(rawAdmin, "tenant-other", {
        sessionRef: SESSION_A,
        cartRef: cartId,
        currency: "USD",
      });
      expect(response.status).toBe(404);
      expect(JSON.stringify(response.body)).toBe(await notFoundEnvelope(rawAdmin));
    });

    it("another session's INACTIVE cart is still the same 404 (ownership before status)", async () => {
      expect.hasAssertions();
      const rawAdmin = buildAdmin();
      const product = await seedProduct(rawAdmin, 1999);
      const victimCart = await newCart(rawAdmin, SESSION_A, product, 1);
      await rawAdmin.publicReads.cart.checkOut({ tenantId: "tenant-local", cartId: victimCart });
      const response = await routesFor(rawAdmin).start({
        sessionRef: SESSION_B,
        cartRef: victimCart,
        currency: "USD",
      });
      expect(response.status).toBe(404);
      expect(JSON.stringify(response.body)).toBe(await notFoundEnvelope(rawAdmin));
    });

    it("the caller's own non-active cart is 409 CART_NOT_ACTIVE, limits off and on", async () => {
      expect.hasAssertions();
      const rawAdmin = buildAdmin();
      const product = await seedProduct(rawAdmin, 1999);
      const cartId = await newCart(rawAdmin, SESSION_A, product, 5);
      await rawAdmin.publicReads.cart.checkOut({ tenantId: "tenant-local", cartId });
      const routes = routesFor(rawAdmin);
      const off = await routes.start({ sessionRef: SESSION_A, cartRef: cartId, currency: "USD" });
      expect(off.status).toBe(409);
      expect(off.body).toMatchObject({
        code: "CART_NOT_ACTIVE",
        message: "CART_NOT_ACTIVE: Cart is not active",
      });
      await withLineLimit(rawAdmin, 3);
      const on = await routes.start({ sessionRef: SESSION_A, cartRef: cartId, currency: "USD" });
      expect(on.status).toBe(409);
      expect(on.body).toMatchObject({ code: "CART_NOT_ACTIVE" });
    });

    it("the caller's own active cart starts a checkout, limits off and on", async () => {
      expect.hasAssertions();
      const rawAdmin = buildAdmin();
      const product = await seedProduct(rawAdmin, 1999);
      const cartId = await newCart(rawAdmin, SESSION_A, product, 2);
      const routes = routesFor(rawAdmin);
      expect(
        (await routes.start({ sessionRef: SESSION_A, cartRef: cartId, currency: "USD" })).status,
      ).toBe(201);
      await withLineLimit(rawAdmin, 5);
      expect(
        (await routes.start({ sessionRef: SESSION_A, cartRef: cartId, currency: "USD" })).status,
      ).toBe(201);
    });
  });

  describe("items", () => {
    async function started(rawAdmin: WiredAdmin) {
      const product = await seedProduct(rawAdmin, 1999);
      const cartA = await newCart(rawAdmin, SESSION_A, product, 1);
      const cartB = await newCart(rawAdmin, SESSION_A, product, 2);
      const routes = routesFor(rawAdmin);
      const session = unwrap<PublicCheckoutSessionDto>(
        await routes.start({ sessionRef: SESSION_A, cartRef: cartA, currency: "USD" }),
        "start",
      );
      return { routes, session, cartA, cartB, product };
    }

    it("the cart the session was started from loads its items", async () => {
      expect.hasAssertions();
      const { routes, session, cartA } = await started(buildAdmin());
      const loaded = await routes.items(session.id, { sessionRef: SESSION_A, cartId: cartA });
      expect(loaded.status).toBe(200);
      expect((loaded.body as PublicCheckoutSessionDto).items).toHaveLength(1);
    });

    it("the caller's OTHER cart (own A vs own B) is the uniform 404; nothing is loaded", async () => {
      expect.hasAssertions();
      const rawAdmin = buildAdmin();
      const { routes, session, cartB } = await started(rawAdmin);
      const response = await routes.items(session.id, { sessionRef: SESSION_A, cartId: cartB });
      expect(response.status).toBe(404);
      expect(JSON.stringify(response.body)).toBe(await notFoundEnvelope(rawAdmin));
      const after = unwrap<PublicCheckoutSessionDto>(
        await routes.get(session.id, SESSION_A),
        "get",
      );
      expect(after.items).toHaveLength(0);
    });

    it("the bound cart, once consumed, is 409 CART_NOT_ACTIVE", async () => {
      expect.hasAssertions();
      const rawAdmin = buildAdmin();
      const { routes, session, cartA } = await started(rawAdmin);
      await rawAdmin.publicReads.cart.checkOut({ tenantId: "tenant-local", cartId: cartA });
      const response = await routes.items(session.id, { sessionRef: SESSION_A, cartId: cartA });
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ code: "CART_NOT_ACTIVE" });
    });

    it("a stranger's session is still the uniform 404 whatever cart it names", async () => {
      expect.hasAssertions();
      const rawAdmin = buildAdmin();
      const { routes, session, cartA } = await started(rawAdmin);
      const response = await routes.items(session.id, { sessionRef: SESSION_B, cartId: cartA });
      expect(response.status).toBe(404);
      expect(JSON.stringify(response.body)).toBe(await notFoundEnvelope(rawAdmin));
    });
  });

  describe("complete", () => {
    /** A checkout ready to complete over an EXISTING cart (several sessions can share one cart). */
    async function readyOver(rawAdmin: WiredAdmin, cartId: string, sessionRef: string) {
      const routes = routesFor(rawAdmin);
      const started = unwrap<PublicCheckoutSessionDto>(
        await routes.start({ sessionRef, cartRef: cartId, currency: "USD" }),
        "start",
      );
      const id = started.id;
      unwrap(await routes.items(id, { sessionRef, cartId }), "items");
      await routes.billingAddress(id, { sessionRef, ...address });
      await routes.shippingAddress(id, { sessionRef, ...address });
      await routes.shippingSelection(id, { sessionRef, method: "standard" });
      await routes.paymentSelection(id, {
        sessionRef,
        paymentMethodRef: "pm_1",
        provider: "stripe",
      });
      unwrap(await routes.contact(id, { sessionRef, email: "guest@example.test" }), "contact");
      await routes.recalculate(id, { sessionRef });
      return { routes, id };
    }

    it("two checkouts preloaded from one cart: the first places the order, the second is refused with no second order", async () => {
      expect.hasAssertions();
      const rawAdmin = buildAdmin();
      const product = await seedProduct(rawAdmin, 1999);
      const cartId = await newCart(rawAdmin, SESSION_A, product, 1);
      const first = await readyOver(rawAdmin, cartId, SESSION_A);
      const second = await readyOver(rawAdmin, cartId, SESSION_A);

      const placed = await first.routes.complete(first.id, {
        sessionRef: SESSION_A,
        idempotencyKey: "idem-first",
      });
      expect(placed.status).toBe(200);
      expect(await orderCount(rawAdmin)).toBe(1);

      const refused = await second.routes.complete(second.id, {
        sessionRef: SESSION_A,
        idempotencyKey: "idem-second",
      });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({
        code: "CART_NOT_ACTIVE",
        message: "CART_NOT_ACTIVE: Cart is not active",
      });
      expect(await orderCount(rawAdmin)).toBe(1);
    });

    it("the first session replayed (fresh key) still returns its own order, never another", async () => {
      expect.hasAssertions();
      const rawAdmin = buildAdmin();
      const product = await seedProduct(rawAdmin, 1999);
      const cartId = await newCart(rawAdmin, SESSION_A, product, 1);
      const first = await readyOver(rawAdmin, cartId, SESSION_A);
      const placed = unwrap<PublicCheckoutSessionDto>(
        await first.routes.complete(first.id, { sessionRef: SESSION_A, idempotencyKey: "idem-1" }),
        "complete",
      );
      const replay = unwrap<PublicCheckoutSessionDto>(
        await first.routes.complete(first.id, { sessionRef: SESSION_A, idempotencyKey: "idem-2" }),
        "replay",
      );
      expect(replay.orderRef).toBe(placed.orderRef);
      expect(await orderCount(rawAdmin)).toBe(1);
    });

    it("a cart changed after the lines were loaded is 409 CART_CHANGED and places no order", async () => {
      expect.hasAssertions();
      const rawAdmin = buildAdmin();
      const product = await seedProduct(rawAdmin, 1999);
      const cartId = await newCart(rawAdmin, SESSION_A, product, 1);
      const ready = await readyOver(rawAdmin, cartId, SESSION_A);
      unwrap(await routesFor(rawAdmin).addCartItem(cartId, SESSION_A, product.productId, 1), "add");
      const refused = await ready.routes.complete(ready.id, {
        sessionRef: SESSION_A,
        idempotencyKey: "idem-1",
      });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({
        code: "CART_CHANGED",
        message: "CART_CHANGED: Cart changed",
      });
      expect(await orderCount(rawAdmin)).toBe(0);
    });

    it("a completed checkout consumes its cart: it is checked out and the session has no current cart", async () => {
      expect.hasAssertions();
      const rawAdmin = buildAdmin();
      const product = await seedProduct(rawAdmin, 1999);
      const cartId = await newCart(rawAdmin, SESSION_A, product, 1);
      const ready = await readyOver(rawAdmin, cartId, SESSION_A);
      expect(
        (await ready.routes.complete(ready.id, { sessionRef: SESSION_A, idempotencyKey: "i-1" }))
          .status,
      ).toBe(200);
      const cart = await rawAdmin.publicReads.cart.get({ tenantId: "tenant-local", cartId });
      expect((cart.body as { status: string }).status).toBe("checked_out");
      const current = await rawAdmin.publicReads.cart.getCurrent({
        tenantId: "tenant-local",
        sessionRef: SESSION_A,
      });
      expect(current.body).toBeNull();
    });
  });
});
