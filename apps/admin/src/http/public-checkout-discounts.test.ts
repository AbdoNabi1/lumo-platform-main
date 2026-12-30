import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator, Principal } from "@platform/contracts";
import type { Coupon } from "@platform/coupons";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import {
  createHttpServer,
  headerTenantResolver,
  registerRoutes,
  type RouteDefinition,
} from "@platform/http";
import { HealthRegistry } from "@platform/health";
import type { Order } from "@platform/orders";
import type { Paginated } from "@platform/types";
import { wireAdmin, type WiredAdmin } from "../composition";
import { discountInputSchema } from "../interfaces/discounts/discount-input";
import { publicCartRoutes } from "./public-cart-routes";
import { publicCheckoutRoutes, type PublicCheckoutSessionDto } from "./public-checkout-routes";
import { controllerDriver, seedSingleVariantProduct } from "./testing/seed-catalog";
import { controllerStockDriver, seedStock } from "./testing/seed-stock";

const TENANT = "tenant-local";
const clock: Clock = { now: () => new Date("2026-10-16T12:00:00.000Z") };
const staff: Principal = { id: "staff-1", kind: "staff", roles: ["admin"], tenantId: TENANT };

interface Response {
  readonly status: number;
  readonly body: unknown;
}

function buildAdmin(): WiredAdmin {
  let n = 0;
  const idGenerator: IdGenerator = { generate: () => `id-${(n += 1)}` };
  return wireAdmin({ serializer: new InMemoryEventSerializer(), idGenerator, clock });
}

function route(routes: readonly RouteDefinition[], method: string, path: string): RouteDefinition {
  const found = routes.find((r) => r.method === method && r.path === path);
  if (found === undefined) throw new Error(`no route ${method} ${path}`);
  return found;
}

function context(sessionRef?: string) {
  return {
    tenantId: TENANT,
    principal: { id: "public", kind: "customer", roles: [] },
    requestId: "req-1",
    headers: sessionRef === undefined ? {} : { "x-cart-session": sessionRef },
  };
}

function unwrap<T>(response: Response, action: string): T {
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`${action} failed (${response.status}): ${JSON.stringify(response.body)}`);
  }
  return response.body as T;
}

/** A 10%-off-the-order code, created the way the admin facade will (promotion + coupon + activation). */
async function createCode(admin: WiredAdmin, code: string): Promise<void> {
  const created = unwrap<{ promotionId: string }>(
    await admin.promotions.create(staff, {
      tenantId: TENANT,
      name: code,
      ruleType: "automatic",
      scope: "cart",
      targetRefs: [],
      rewardType: "percentage",
      rewardValue: 10,
      stackable: false,
      priority: 0,
      startsAt: new Date("2026-01-01T00:00:00.000Z"),
      method: "code",
    }),
    "create promotion",
  );
  unwrap(
    await admin.coupons.create(staff, {
      tenantId: TENANT,
      code,
      promotionRef: created.promotionId,
      multiUse: true,
    }),
    "create coupon",
  );
  unwrap(
    await admin.promotions.advance(staff, {
      tenantId: TENANT,
      promotionId: created.promotionId,
      toStatus: "active",
    }),
    "activate",
  );
}

/** A guest checkout with one 19.99 line, both addresses, shipping and payment chosen. */
async function readyCheckout(admin: WiredAdmin, sessionRef: string) {
  const product = await seedSingleVariantProduct(
    controllerDriver(admin.publicReads.products, TENANT),
    "P-1",
    1999,
  );
  await seedStock(controllerStockDriver(admin.inventory, staff, TENANT), {
    productId: product.productId,
    variantId: product.variantId,
    quantity: 100,
  });
  const cartRoutes = publicCartRoutes(admin);
  const checkoutRoutes = publicCheckoutRoutes(admin);
  const call = (
    routes: readonly RouteDefinition[],
    method: string,
    path: string,
    params: Record<string, string>,
    body?: unknown,
    query: Record<string, string> = {},
  ) =>
    route(routes, method, path).handle({
      body,
      params,
      query,
      context: context(sessionRef),
    } as never) as Promise<Response>;

  const cart = unwrap<{ id: string }>(
    await call(cartRoutes, "POST", "/public/carts", {}, { sessionRef, currency: "USD" }),
    "cart",
  );
  await call(
    cartRoutes,
    "POST",
    "/public/carts/:cartId/items",
    { cartId: cart.id },
    { sessionRef, productId: product.productId, quantity: 1 },
  );
  const started = unwrap<PublicCheckoutSessionDto>(
    await call(
      checkoutRoutes,
      "POST",
      "/public/checkouts",
      {},
      { sessionRef, cartRef: cart.id, currency: "USD" },
    ),
    "start",
  );
  const id = { checkoutSessionId: started.id };
  const address = {
    sessionRef,
    line1: "1 Main St",
    city: "Springfield",
    postalCode: "00000",
    country: "US",
  };
  await call(checkoutRoutes, "POST", "/public/checkouts/:checkoutSessionId/items", id, {
    sessionRef,
    cartId: cart.id,
  });
  await call(
    checkoutRoutes,
    "POST",
    "/public/checkouts/:checkoutSessionId/billing-address",
    id,
    address,
  );
  await call(
    checkoutRoutes,
    "POST",
    "/public/checkouts/:checkoutSessionId/shipping-address",
    id,
    address,
  );
  await call(
    checkoutRoutes,
    "POST",
    "/public/checkouts/:checkoutSessionId/shipping-selection",
    id,
    { sessionRef, method: "standard" },
  );
  await call(checkoutRoutes, "POST", "/public/checkouts/:checkoutSessionId/payment-selection", id, {
    sessionRef,
    paymentMethodRef: "pm_1",
    provider: "stripe",
  });
  await call(checkoutRoutes, "POST", "/public/checkouts/:checkoutSessionId/contact", id, {
    sessionRef,
    email: "guest@example.com",
  });
  await call(checkoutRoutes, "POST", "/public/checkouts/:checkoutSessionId/recalculate", id, {
    sessionRef,
  });

  return {
    id,
    addCode: (code: string, ref = sessionRef) =>
      route(checkoutRoutes, "POST", "/public/checkouts/:checkoutSessionId/discount-codes").handle({
        body: { sessionRef: ref, code },
        params: id,
        query: {},
        context: context(ref),
      } as never) as Promise<Response>,
    removeCode: (code: string) =>
      call(checkoutRoutes, "DELETE", "/public/checkouts/:checkoutSessionId/discount-codes/:code", {
        ...id,
        code,
      }),
    complete: () =>
      call(checkoutRoutes, "POST", "/public/checkouts/:checkoutSessionId/complete", id, {
        sessionRef,
        idempotencyKey: "k-1",
      }),
  };
}

/** The checkout routes on the real server: parsing, limits, path decoding and error mapping included. */
async function checkoutServer(admin: WiredAdmin) {
  const cache = new Map<string, unknown>();
  let requests = 0;
  const deps = {
    logger: { debug: noop, info: noop, warn: noop, error: noop },
    idGenerator: { generate: () => `req-${(requests += 1)}` },
    authenticator: { verify: () => Promise.resolve(null) },
    guard: { ensure: () => Promise.resolve(null) },
    tenantResolvers: [headerTenantResolver],
    rateLimiter: {
      consume: () => Promise.resolve({ allowed: true, remaining: 99, retryAfterMs: 0 }),
    },
    rateLimit: { limit: 300, windowMs: 60_000 },
    idempotencyKeys: {
      claim: (key: string) =>
        Promise.resolve({ key, token: "t", release: () => Promise.resolve(true) }),
    },
    responseCache: {
      get: <T>(key: string) => Promise.resolve((cache.get(key) as T | undefined) ?? null),
      set: (key: string, value: unknown) => Promise.resolve(void cache.set(key, value)),
      delete: (key: string) => Promise.resolve(void cache.delete(key)),
      has: (key: string) => Promise.resolve(cache.has(key)),
    },
    health: new HealthRegistry(),
    api: { title: "test", description: "test" },
  } as unknown as Parameters<typeof registerRoutes>[1];
  const app = createHttpServer(deps);
  await registerRoutes(app, deps, publicCheckoutRoutes(admin));
  return app;
}
const noop = () => undefined;

describe("an Arabic code over HTTP", () => {
  const LONGEST = "شيبنج".repeat(6) + "حر";
  /** Every letter with a shadda and a fatha, as a phone's keyboard may send it: 96 characters. */
  const MARKED = [...LONGEST].map((letter) => `${letter}\u0651\u064e`).join("");

  async function shop(code = LONGEST) {
    const admin = buildAdmin();
    await createCode(admin, code);
    const checkout = await readyCheckout(admin, "s-1");
    const app = await checkoutServer(admin);
    const base = `/api/v1/public/checkouts/${checkout.id.checkoutSessionId}/discount-codes`;
    const headers = { "x-tenant-id": TENANT, "x-cart-session": "s-1" };
    const add = (code: string) =>
      app.inject({ method: "POST", url: base, headers, payload: { sessionRef: "s-1", code } });
    const remove = (code: string) =>
      app.inject({ method: "DELETE", url: `${base}/${encodeURIComponent(code)}`, headers });
    const complete = () =>
      app.inject({
        method: "POST",
        url: `/api/v1/public/checkouts/${checkout.id.checkoutSessionId}/complete`,
        headers,
        payload: { sessionRef: "s-1", idempotencyKey: "k-http" },
      });
    return { admin, app, add, remove, complete };
  }

  it("places the order of a shopper who typed the code with marks", async () => {
    const { admin, app, add, complete } = await shop("شيبنج");
    expect((await add("شِيبنج")).statusCode).toBe(200);
    const completed = await complete();
    expect(completed.statusCode).toBe(200);
    const order = unwrap<Order>(
      (await admin.orders.getOrder(staff, {
        tenantId: TENANT,
        orderId: completed.json<PublicCheckoutSessionDto>().orderRef ?? "",
      })) as Response,
      "order",
    );
    expect(order.totals?.discountMinor).toBe(199);
    expect(order.totals?.discounts.map((d) => d.code)).toEqual(["شيبنج"]);
    await app.close();
  });

  it("applies a code of 32 letters, however it is marked, and removes it by its path", async () => {
    expect(LONGEST).toHaveLength(32);
    const { app, add, remove } = await shop();
    // 64 characters: one mark on each letter, the old bound of the body.
    const once = [...LONGEST].map((letter) => `${letter}\u064e`).join("");
    expect(once).toHaveLength(64);
    for (const typed of [LONGEST, once, MARKED]) {
      const added = await add(typed);
      expect(added.statusCode).toBe(200);
      const session = added.json<PublicCheckoutSessionDto>();
      expect(session.discount.codes).toEqual([{ code: LONGEST, applicable: true, reason: null }]);
      expect(session.totals?.discountMinor).toBe(199);

      const removed = await remove(LONGEST);
      expect(removed.statusCode).toBe(200);
      expect(removed.json<PublicCheckoutSessionDto>().discount.codes).toEqual([]);
      expect(removed.json<PublicCheckoutSessionDto>().totals?.discountMinor).toBe(0);
    }
    await app.close();
  });

  it.each([
    ["129 characters", "ش".repeat(129)],
    // One character that NFKC writes as 18.
    ["a text that grows when it is normalized", "ﷺ".repeat(100)],
    ["marks alone", "\u0651\u064e"],
    ["33 letters", "ش".repeat(33)],
  ])("refuses %s without a server error and without a discount", async (_what, code) => {
    const { app, add } = await shop();
    const answer = await add(code);
    expect(answer.statusCode).toBeLessThan(500);
    if (answer.statusCode === 200) {
      const session = answer.json<PublicCheckoutSessionDto>();
      expect(session.totals?.discountMinor).toBe(0);
      expect(session.discount.codes.filter((entry) => entry.applicable)).toEqual([]);
    }
    await app.close();
  });
});

describe("public checkout — discount codes (Phase 2)", () => {
  it("applies a code: the session shows it and the total drops", async () => {
    const admin = buildAdmin();
    await createCode(admin, "SALE10");
    const checkout = await readyCheckout(admin, "s-1");

    const session = unwrap<PublicCheckoutSessionDto>(await checkout.addCode("sale10"), "add code");

    expect(session.discount.codes).toEqual([{ code: "SALE10", applicable: true, reason: null }]);
    expect(session.discount.applied).toEqual([
      { title: "SALE10", code: "SALE10", discountClass: "order", amountMinor: 199 },
    ]);
    expect(session.totals?.discountMinor).toBe(199);
  });

  it("refuses an unknown code with 422 and the reason", async () => {
    const admin = buildAdmin();
    const checkout = await readyCheckout(admin, "s-1");
    const response = await checkout.addCode("NOPE");
    expect(response.status).toBe(422);
    expect(JSON.stringify(response.body)).toContain("not_found");
  });

  it("removes a code and its discount", async () => {
    const admin = buildAdmin();
    await createCode(admin, "SALE10");
    const checkout = await readyCheckout(admin, "s-1");
    await checkout.addCode("SALE10");
    const session = unwrap<PublicCheckoutSessionDto>(await checkout.removeCode("SALE10"), "remove");
    expect(session.discount.codes).toEqual([]);
    expect(session.totals?.discountMinor).toBe(0);
  });

  it("takes an Arabic code from the discount form to the order, however the shopper types it", async () => {
    const admin = buildAdmin();
    unwrap(
      await admin.discounts.create(staff, {
        tenantId: TENANT,
        input: discountInputSchema.parse({
          type: "amount_off_order",
          method: "code",
          code: "شيبنج-10",
          value: { kind: "percentage", amount: 10 },
          minimumRequirement: { kind: "none" },
          customerEligibility: { kind: "all" },
          oncePerCustomer: false,
          combinesWith: { product: false, order: false, shipping: false },
          startsAt: "2026-01-01T00:00:00.000Z",
        }),
      }),
      "create discount",
    );
    const checkout = await readyCheckout(admin, "s-1");

    const added = unwrap<PublicCheckoutSessionDto>(await checkout.addCode(" شِيبنج-١٠ "), "add");
    expect(added.discount.codes).toEqual([{ code: "شيبنج-10", applicable: true, reason: null }]);
    expect(added.totals?.discountMinor).toBe(199);

    const removed = unwrap<PublicCheckoutSessionDto>(
      await checkout.removeCode("شيبنج-10"),
      "remove",
    );
    expect(removed.discount.codes).toEqual([]);
    expect(removed.totals?.discountMinor).toBe(0);

    unwrap(await checkout.addCode("شيبنج-10"), "add again");
    const completed = unwrap<PublicCheckoutSessionDto>(await checkout.complete(), "complete");
    const order = unwrap<Order>(
      (await admin.orders.getOrder(staff, {
        tenantId: TENANT,
        orderId: completed.orderRef ?? "",
      })) as Response,
      "order",
    );
    expect(order.totals?.discounts.map((d) => d.code)).toEqual(["شيبنج-10"]);
  });

  it("does not let another session add a code to this checkout", async () => {
    const admin = buildAdmin();
    await createCode(admin, "SALE10");
    const checkout = await readyCheckout(admin, "s-1");
    expect((await checkout.addCode("SALE10", "someone-else")).status).toBe(404);
  });

  it("places the order with the discount and counts the code's use", async () => {
    const admin = buildAdmin();
    await createCode(admin, "SALE10");
    const checkout = await readyCheckout(admin, "s-1");
    await checkout.addCode("SALE10");

    const completed = unwrap<PublicCheckoutSessionDto>(await checkout.complete(), "complete");

    const order = unwrap<Order>(
      (await admin.orders.getOrder(staff, {
        tenantId: TENANT,
        orderId: completed.orderRef ?? "",
      })) as Response,
      "order",
    );
    expect(order.totals?.discountMinor).toBe(199);
    expect(order.totals?.discounts.map((d) => d.code)).toEqual(["SALE10"]);
    const coupons = unwrap<Paginated<Coupon>>(
      (await admin.coupons.list(staff, { tenantId: TENANT, first: 10 })) as Response,
      "coupons",
    );
    expect(coupons.items[0]?.usageCount).toBe(1);
  });
});
