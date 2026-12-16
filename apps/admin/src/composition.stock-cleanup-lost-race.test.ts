import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type {
  AuthenticatedIdentity,
  Authenticator,
  Cache,
  Clock,
  IdempotencyClaim,
  IdempotencyKeyStore,
  RateLimiter,
} from "@platform/contracts";
import type { InventoryValidationPort } from "@platform/checkout";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { StockCleanupRunner } from "./infrastructure/cross-context/order-stock-cleanup";
import { InMemoryAuditTrail } from "./infrastructure/in-memory-audit-trail";
import { createAdminHttpApi } from "./http/server";
import {
  httpDriver,
  seedSingleVariantProduct,
  type SeededProduct,
} from "./http/testing/seed-catalog";
import { httpStockDriver, seedStock } from "./http/testing/seed-stock";

/**
 * Wave 3b-1b (R7), C3 §7 acceptance on the REAL wired graph: the Checkout LOST-RACE path (the reservation fails,
 * Checkout releases what it held and cancels the order it just placed) is built over the same cleanup runner as
 * Orders' own cancel. With a runner that fails, the shopper still gets the normal 409 OUT_OF_STOCK, the order is
 * persisted as cancelled and the stock is untouched.
 *
 * `complete-checkout` calls the runner TWICE on this path, in a fixed order: first Checkout's own
 * `stockReservation.release` (the construction at composition `new OrdersStockReleaseAdapter(...)` inside the
 * checkout deps), then the cancellation it requests, which runs Orders' own stock release. Failing call 0, call 1
 * or both therefore proves each construction is reached and each tolerates the failure on its own.
 */
beforeEach(() => {
  expect.hasAssertions();
});

const clock: Clock = { now: () => new Date("2026-10-11T00:00:00.000Z") };
const staff: AuthenticatedIdentity = { id: "staff-1", kind: "staff", roles: ["admin"] };
const TENANT = "t-1";

function infra() {
  const kv = new Map<string, unknown>();
  const cache: Cache = {
    get: <T>(k: string) => Promise.resolve((kv.get(`cache:${k}`) as T | undefined) ?? null),
    set: (k, v) => {
      kv.set(`cache:${k}`, JSON.parse(JSON.stringify(v)));
      return Promise.resolve();
    },
    delete: (k) => {
      kv.delete(`cache:${k}`);
      return Promise.resolve();
    },
    has: (k) => Promise.resolve(kv.has(`cache:${k}`)),
  };
  const idempotencyKeys: IdempotencyKeyStore = {
    claim: (key): Promise<IdempotencyClaim | null> => {
      if (kv.has(`idem:${key}`)) return Promise.resolve(null);
      kv.set(`idem:${key}`, true);
      return Promise.resolve({
        key,
        token: "t",
        release: () => Promise.resolve(kv.delete(`idem:${key}`)),
      });
    },
  };
  const rateLimiter: RateLimiter = {
    consume: () => Promise.resolve({ allowed: true, remaining: 999, retryAfterMs: 0 }),
  };
  const authenticator: Authenticator = {
    verify: (token) => Promise.resolve(token === "good" ? staff : null),
  };
  return { cache, idempotencyKeys, rateLimiter, authenticator };
}

let counter = 0;
const idGenerator = { generate: () => `id-${(counter += 1)}` };

interface StockRow {
  readonly variantId: string | null;
  readonly onHand: number;
  readonly reserved: number;
  readonly available: number;
}

type Failure = "sync throw" | "rejected promise" | "release refused";
type FailingCalls = readonly number[];

describe("the Checkout lost race with a failing cleanup runner", () => {
  let app: FastifyInstance;
  let keys = 0;
  let calls: { tenantId: string; orderId: string }[] = [];
  /**
   * The orchestration trace: every runner entry AND the moment Orders' cancellation reaches its cleanup step
   * (`fulfillmentCancel`, which `AdvanceOrder` calls on a committed cancellation right before it releases stock).
   * Only the order of these entries tells Checkout's own release apart from Orders' cancel cleanup, because both
   * reach the runner with identical arguments.
   */
  let trace: string[] = [];

  afterEach(async () => {
    await app.close();
  });

  /** Wraps the REAL runner: the listed call indexes fail as `how`, every other call is the real coordinator. */
  async function start(how: Failure, failing: FailingCalls) {
    calls = [];
    trace = [];
    const fx = infra();
    const alwaysValid: InventoryValidationPort = {
      validate: () => Promise.resolve({ valid: true }),
    };
    app = await createAdminHttpApi({
      serializer: new InMemoryEventSerializer(),
      idGenerator,
      clock,
      auditTrail: new InMemoryAuditTrail(),
      authenticator: fx.authenticator,
      rateLimiter: fx.rateLimiter,
      idempotencyKeys: fx.idempotencyKeys,
      responseCache: fx.cache,
      inventoryValidation: alwaysValid,
      // A recorder, not a behaviour change: the lost-race order has no fulfilment yet, so the real adapter would
      // find nothing to cancel either. It marks where Orders' cancellation begins its cleanup.
      fulfillmentCancel: {
        cancelOpenFulfillment: () => {
          trace.push("orders cancellation cleanup begins");
          return Promise.resolve();
        },
      },
      wrapStockCleanupRunner: (real): StockCleanupRunner => ({
        run: (tenantId, orderId) => {
          const index = calls.length;
          calls.push({ tenantId, orderId });
          trace.push(`runner call ${index}`);
          if (!failing.includes(index)) return real.run(tenantId, orderId);
          if (how === "sync throw") throw new Error("cleanup exploded synchronously");
          return Promise.reject(
            new Error(how === "release refused" ? "release refused: store unavailable" : "boom"),
          );
        },
      }),
    });
  }

  const staffHeaders = {
    authorization: "Bearer good",
    "x-tenant-id": TENANT,
    "content-type": "application/json",
  };
  const shopper = { "x-tenant-id": TENANT, "content-type": "application/json" };

  async function send(
    method: "GET" | "POST",
    url: string,
    headers: Record<string, string>,
    payload?: unknown,
  ) {
    keys += 1;
    return app.inject({
      method,
      url: `/api/v1${url}`,
      headers: method === "GET" ? headers : { ...headers, "idempotency-key": `lost-${keys}` },
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  }
  function ok<T>(res: { statusCode: number; body: string; json: () => unknown }, what: string): T {
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`${what} failed (${res.statusCode}): ${res.body}`);
    }
    return res.json() as T;
  }

  async function productWithStock(quantity: number): Promise<SeededProduct> {
    const driver = async (method: string, url: string, payload?: unknown) =>
      method === "GET"
        ? send("GET", url, staffHeaders)
        : send("POST", url, staffHeaders, payload ?? {});
    const product = await seedSingleVariantProduct(httpDriver(driver), "MUG", 2000);
    await seedStock(httpStockDriver(driver), {
      productId: product.productId,
      variantId: product.variantId,
      quantity,
    });
    return product;
  }

  async function stock(product: SeededProduct): Promise<StockRow> {
    const rows = ok<StockRow[]>(
      await send("GET", `/products/${product.productId}/inventory`, staffHeaders),
      "read stock",
    );
    const row = rows.find((r) => r.variantId === product.variantId) ?? rows[0];
    if (row === undefined) throw new Error("no stock row");
    return row;
  }

  const address = { line1: "1 Main St", city: "Springfield", postalCode: "00000", country: "US" };

  async function completeCheckout(sessionRef: string, product: SeededProduct, quantity: number) {
    const cart = ok<{ id: string }>(
      await send("POST", "/public/carts", shopper, { sessionRef, currency: "USD" }),
      "create cart",
    );
    ok(
      await send("POST", `/public/carts/${cart.id}/items`, shopper, {
        sessionRef,
        productId: product.productId,
        variantId: product.variantId,
        quantity,
      }),
      "add item",
    );
    const started = ok<{ id: string }>(
      await send("POST", "/public/checkouts", shopper, {
        sessionRef,
        cartRef: cart.id,
        currency: "USD",
      }),
      "start checkout",
    );
    const base = `/public/checkouts/${started.id}`;
    ok(await send("POST", `${base}/items`, shopper, { sessionRef, cartId: cart.id }), "items");
    ok(await send("POST", `${base}/billing-address`, shopper, { sessionRef, ...address }), "bill");
    ok(await send("POST", `${base}/shipping-address`, shopper, { sessionRef, ...address }), "ship");
    ok(
      await send("POST", `${base}/shipping-selection`, shopper, { sessionRef, method: "standard" }),
      "method",
    );
    ok(
      await send("POST", `${base}/payment-selection`, shopper, {
        sessionRef,
        paymentMethodRef: "pm_1",
        provider: "stripe",
      }),
      "payment",
    );
    ok(
      await send("POST", `${base}/contact`, shopper, { sessionRef, email: "guest@example.com" }),
      "contact",
    );
    ok(await send("POST", `${base}/recalculate`, shopper, { sessionRef }), "recalculate");
    return send("POST", `${base}/complete`, shopper, {
      sessionRef,
      idempotencyKey: `k-${sessionRef}`,
    });
  }

  const SCENARIOS: readonly (readonly [string, Failure, FailingCalls])[] = [
    ["Checkout's own release fails (sync throw)", "sync throw", [0]],
    ["Checkout's own release fails (rejected promise)", "rejected promise", [0]],
    ["Orders' cancel cleanup fails (sync throw)", "sync throw", [1]],
    ["Orders' cancel cleanup fails (rejected promise)", "rejected promise", [1]],
    ["both fail, release refused", "release refused", [0, 1]],
    ["both fail, sync throw", "sync throw", [0, 1]],
  ];

  it.each(SCENARIOS)(
    "%s: the shopper still gets 409 OUT_OF_STOCK, the order is cancelled, the stock is untouched",
    async (_name, how, failing) => {
      await start(how, failing);
      const mug = await productWithStock(2);

      const done = await completeCheckout("s-race", mug, 3);

      expect(done.statusCode).toBe(409);
      const body = done.json() as { code: string; message: string; lines: unknown[] };
      expect(body.code).toBe("OUT_OF_STOCK");
      expect(body.message.startsWith("OUT_OF_STOCK:")).toBe(true);
      expect(body.lines).toEqual([]);
      // The runner was reached by BOTH constructions, with this tenant and ONE order...
      expect(calls).toHaveLength(2);
      expect(calls[0]?.tenantId).toBe(TENANT);
      expect(calls[1]).toEqual(calls[0]);
      // ...in this order: Checkout's own release (call 0) strictly BEFORE Orders' cancellation, whose cleanup
      // (call 1) follows it. The index-based failure injection above depends on exactly this order.
      expect(trace).toEqual([
        "runner call 0",
        "orders cancellation cleanup begins",
        "runner call 1",
      ]);
      expect(await stock(mug)).toMatchObject({ onHand: 2, reserved: 0, available: 2 });
      const orders = ok<{ items: { id: string; status: string }[] }>(
        await send("GET", "/orders?first=50", staffHeaders),
        "list orders",
      );
      expect(orders.items.map((o) => `${o.id}:${o.status}`)).toEqual([
        `${calls[0]?.orderId}:cancelled`,
      ]);
      // SF-1 (D1, gate 2): the shopper keeps the cart of the order that was refused.
      const current = ok<{ cart: { status: string } | null }>(
        await send("GET", "/public/carts/current", { ...shopper, "x-cart-session": "s-race" }),
        "current cart",
      );
      expect(current.cart).toMatchObject({ status: "active" });
    },
  );
});
