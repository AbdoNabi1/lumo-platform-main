import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type {
  AuthenticatedContext,
  AuthenticatedIdentity,
  Cache,
  ClaimsAuthenticator,
  Clock,
  IdempotencyClaim,
  IdempotencyKeyStore,
  PaymentIntentRequest,
  PaymentProvider,
  RateLimiter,
} from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { ProviderRegistration } from "@platform/payments";
import {
  concatenateSignedFields,
  parsePaymobConfig,
  verifyPaymobSignature,
} from "@platform/psp-paymob";
import { logger } from "@platform/utils";
import { createAdminHttpApi } from "./server";
import { httpDriver, seedSingleVariantProduct, type SeededProduct } from "./testing/seed-catalog";
import { httpStockDriver, seedStock } from "./testing/seed-stock";

/**
 * WP-13 through the REAL admin pipeline (`createAdminHttpApi`, `tenantMode: "multi"` — so
 * `assertMultiTenantReady` walks the composed graph, resolver included, on every boot here).
 * Only the outside world is doubled: the PSPs. The Paymob double verifies webhooks with the REAL
 * `verifyPaymobSignature` against the merchant's own HMAC secret, and every double records which
 * merchant's credential served each call.
 */

const clock: Clock = { now: () => new Date("2026-09-23T00:00:00.000Z") };
const staff: AuthenticatedIdentity = { id: "staff-1", kind: "staff", roles: ["admin"] };
const sessions: Record<string, AuthenticatedContext> = {
  "tok-a": { principal: staff, claims: { tenant_id: "tenant-a" } },
  "tok-b": { principal: staff, claims: { tenant_id: "tenant-b" } },
};

interface Call {
  readonly provider: string;
  readonly op: "createIntent" | "refund" | "capture" | "cancel";
  readonly tenantId?: string;
  readonly secretKey?: string;
  readonly reference?: string;
}
let calls: Call[] = [];
let paymobOrderSeq = 900_000;

function stripeDouble(): PaymentProvider {
  let n = 0;
  return {
    createIntent: (request: PaymentIntentRequest) => {
      n += 1;
      calls.push({ provider: "stripe", op: "createIntent", tenantId: request.tenantId });
      return Promise.resolve({ providerIntentId: `pi_stripe_${n}`, clientHandle: `cs_${n}` });
    },
    capture: (reference: string) => {
      calls.push({ provider: "stripe", op: "capture", reference });
      return Promise.resolve();
    },
    cancel: (reference: string) => {
      calls.push({ provider: "stripe", op: "cancel", reference });
      return Promise.resolve();
    },
    refund: (reference: string) => {
      calls.push({ provider: "stripe", op: "refund", reference });
      return Promise.resolve();
    },
    verifyWebhook: () => Promise.resolve(true),
  };
}

function paymobDouble(config: {
  secretKey: string;
  hmacSecret: string;
  publicKey: string;
}): PaymentProvider {
  return {
    createIntent: (request: PaymentIntentRequest) => {
      calls.push({
        provider: "paymob",
        op: "createIntent",
        tenantId: request.tenantId,
        secretKey: config.secretKey,
      });
      paymobOrderSeq += 1;
      return Promise.resolve({
        providerIntentId: String(paymobOrderSeq),
        clientHandle: `https://pay.example.test/?publicKey=${config.publicKey}`,
      });
    },
    capture: () => Promise.reject(new Error("Paymob does not capture")),
    cancel: () => Promise.reject(new Error("Paymob does not cancel")),
    refund: (reference: string) => {
      calls.push({ provider: "paymob", op: "refund", secretKey: config.secretKey, reference });
      return Promise.resolve();
    },
    verifyWebhook: (payload: Uint8Array, signature: string) =>
      Promise.resolve(verifyPaymobSignature({ payload, signature, secret: config.hmacSecret })),
  };
}

/** Paymob as the runtime registers it (same declarations, real config parser) over the doubled PSP. */
const paymobRegistration: ProviderRegistration = {
  key: "paymob",
  capabilities: {
    settlesAtPayTime: true,
    deliversWebhooks: true,
    requiresMerchantCredentials: true,
    chargesOffSession: false,
  },
  backing: "real",
  credentialFields: ["secretKey", "hmacSecret", "publicKey"],
  parseConfig: (raw) => {
    const parsed = parsePaymobConfig(raw);
    return parsed.ok ? { ok: true, value: { ...parsed.value } } : parsed;
  },
  create: ({ credentials }) =>
    paymobDouble({
      secretKey: credentials.secretKey ?? "",
      hmacSecret: credentials.hmacSecret ?? "",
      publicKey: credentials.publicKey ?? "",
    }),
};

/**
 * A provider that exists nowhere in this repository outside this test: its own key, credentials,
 * routing config and capabilities. Registered exactly the way Paymob is — that is the point.
 */
const ACME_KEY = "acme-pay";
const acmeRegistration: ProviderRegistration = {
  key: ACME_KEY,
  capabilities: {
    settlesAtPayTime: false,
    deliversWebhooks: true,
    requiresMerchantCredentials: true,
    chargesOffSession: true,
  },
  backing: "real",
  credentialFields: ["apiKey"],
  parseConfig: (raw) => {
    const code = (raw as { merchantCode?: unknown } | null)?.merchantCode;
    return typeof code === "string" && /^M\d+$/.test(code)
      ? { ok: true, value: { merchantCode: code } }
      : { ok: false, reason: "merchantCode must look like M123" };
  },
  create: ({ config, credentials }) => ({
    createIntent: (request: PaymentIntentRequest) => {
      calls.push({
        provider: ACME_KEY,
        op: "createIntent",
        tenantId: request.tenantId,
        secretKey: credentials.apiKey,
      });
      return Promise.resolve({
        providerIntentId: `acme_${String(config.merchantCode)}_${request.orderRef}`,
        clientHandle: `https://pay.acme.example.test/${String(config.merchantCode)}`,
      });
    },
    capture: () => Promise.resolve(),
    cancel: () => Promise.resolve(),
    refund: () => Promise.resolve(),
    verifyWebhook: () => Promise.resolve(true),
    // Declared off-session above, so it must implement the port (the registration type requires it).
    chargeStoredMethod: () => Promise.resolve({ providerReference: "acme-charge" }),
  }),
};

function infra() {
  const kv = new Map<string, unknown>();
  const cache: Cache = {
    get: async <T>(k: string) => (kv.get(`cache:${k}`) as T | undefined) ?? null,
    set: async (k, v) => void kv.set(`cache:${k}`, JSON.parse(JSON.stringify(v))),
    delete: async (k) => void kv.delete(`cache:${k}`),
    has: async (k) => kv.has(`cache:${k}`),
  };
  const idempotencyKeys: IdempotencyKeyStore = {
    claim: async (key): Promise<IdempotencyClaim | null> => {
      if (kv.has(`idem:${key}`)) return null;
      kv.set(`idem:${key}`, true);
      return { key, token: "t", release: async () => kv.delete(`idem:${key}`) };
    },
  };
  const rateLimiter: RateLimiter = {
    consume: async () => ({ allowed: true, remaining: 999, retryAfterMs: 0 }),
  };
  const authenticator: ClaimsAuthenticator = {
    verify: async (token) => sessions[token]?.principal ?? null,
    verifyWithClaims: async (token) => sessions[token] ?? null,
  };
  return { cache, idempotencyKeys, rateLimiter, authenticator };
}

let n = 0;
// UUID-shaped like production's UUIDv7: the order's money record only accepts uuid order ids.
const idGenerator = {
  generate: () => `00000000-0000-7000-8000-${(n += 1).toString(16).padStart(12, "0")}`,
};

const CREDS = {
  a: { secretKey: "SK-MERCHANT-A-secret", hmacSecret: "HMAC-MERCHANT-A", publicKey: "PK-A" },
  b: { secretKey: "SK-MERCHANT-B-secret", hmacSecret: "HMAC-MERCHANT-B", publicKey: "PK-B" },
};
const ALL_SECRETS = [CREDS.a.secretKey, CREDS.a.hmacSecret, CREDS.b.secretKey, CREDS.b.hmacSecret];

describe("merchant payments through the real HTTP pipeline (WP-13)", () => {
  let app: FastifyInstance;
  let logLines: string[];
  let seeded: Map<string, SeededProduct>;

  beforeEach(async () => {
    calls = [];
    logLines = [];
    seeded = new Map();
    for (const level of ["debug", "info", "warn", "error"] as const) {
      vi.spyOn(logger, level).mockImplementation((message: string, context?: object) => {
        logLines.push(`${message} ${JSON.stringify(context ?? {})}`);
      });
    }
    const fx = infra();
    app = await createAdminHttpApi({
      tenantMode: "multi",
      tenantGate: { availability: async () => "active" as const }, // fixture tenants have no Tenant row (T10.6)
      serializer: new InMemoryEventSerializer(),
      idGenerator,
      clock,
      authenticator: fx.authenticator,
      rateLimiter: fx.rateLimiter,
      idempotencyKeys: fx.idempotencyKeys,
      responseCache: fx.cache,
      paymentProvider: stripeDouble(),
      providerRegistrations: [paymobRegistration, acmeRegistration],
    });
  });
  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  const admin = (token: string) => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
  });
  const storefront = (tenant: string, extra: Record<string, string> = {}) => ({
    "x-tenant-id": tenant,
    "content-type": "application/json",
    ...extra,
  });
  const send = (method: "POST" | "GET" | "PUT", url: string, headers: object, payload?: unknown) =>
    app.inject({
      method,
      url: `/api/v1${url}`,
      headers: headers as Record<string, string>,
      ...(payload === undefined ? {} : { payload: payload as object }),
    });
  const post = (url: string, headers: object, payload: unknown) =>
    send("POST", url, headers, payload);
  const get = (url: string, headers: object) => send("GET", url, headers);
  function ok<T>(res: { statusCode: number; body: string; json: () => unknown }, what: string): T {
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`${what} failed (${res.statusCode}): ${res.body}`);
    }
    return res.json() as T;
  }

  /** The tenant a staff token belongs to (see `sessions`). */
  function tenantOf(token: string): string {
    const tenant = sessions[token]?.claims?.["tenant_id"];
    if (typeof tenant !== "string") throw new Error(`no tenant for token ${token}`);
    return tenant;
  }

  /**
   * One published product (1999) per merchant, made by that merchant's staff through the real
   * product routes — the cart prices a line from this variant (Plan 2A), not from a Pricing row.
   */
  async function seedProduct(token: string): Promise<void> {
    const tenant = tenantOf(token);
    if (seeded.has(tenant)) return;
    const driver = httpDriver(async (method, url, payload) =>
      method === "GET" ? get(url, admin(token)) : post(url, admin(token), payload ?? {}),
    );
    const product = await seedSingleVariantProduct(driver, "P-1", 1999);
    // Completing a checkout needs stock somewhere (Plan 2B-3): the shared helper puts it there.
    await seedStock(
      httpStockDriver(async (method, url, payload) =>
        method === "GET" ? get(url, admin(token)) : post(url, admin(token), payload ?? {}),
      ),
      { productId: product.productId, variantId: product.variantId, quantity: 100 },
    );
    seeded.set(tenant, product);
  }

  function productOf(tenant: string): SeededProduct {
    const product = seeded.get(tenant);
    if (product === undefined) throw new Error(`no product seeded for ${tenant}`);
    return product;
  }

  async function configureMerchant(
    token: string,
    body: unknown,
  ): Promise<{ statusCode: number; body: string; json: () => unknown }> {
    return send("PUT", "/payments/settings", admin(token), body);
  }

  const address = { line1: "1 Main St", city: "Springfield", postalCode: "00000", country: "US" };

  /** cart → checkout → everything up to (not including) complete, as the anonymous storefront. */
  async function readyCheckout(tenant: string, sessionRef: string, provider: string) {
    const h = storefront(tenant);
    const cart = ok<{ id: string }>(
      await post("/public/carts", h, { sessionRef, currency: "USD" }),
      "create cart",
    );
    ok(
      await post(`/public/carts/${cart.id}/items`, h, {
        sessionRef,
        productId: productOf(tenant).productId,
        quantity: 1,
      }),
      "add item",
    );
    const started = ok<{ id: string }>(
      await post("/public/checkouts", h, { sessionRef, cartRef: cart.id, currency: "USD" }),
      "start checkout",
    );
    const base = `/public/checkouts/${started.id}`;
    ok(await post(`${base}/items`, h, { sessionRef, cartId: cart.id }), "load items");
    ok(await post(`${base}/billing-address`, h, { sessionRef, ...address }), "billing");
    ok(await post(`${base}/shipping-address`, h, { sessionRef, ...address }), "shipping");
    ok(
      await post(`${base}/shipping-selection`, h, { sessionRef, method: "standard" }),
      "shipping method",
    );
    const selection = await post(`${base}/payment-selection`, h, {
      sessionRef,
      paymentMethodRef: `pm_${provider}`,
      provider,
    });
    ok(
      await post(`${base}/contact`, h, { sessionRef, email: `${sessionRef}@example.com` }),
      "contact",
    );
    ok(await post(`${base}/recalculate`, h, { sessionRef }), "recalculate");
    return {
      base,
      h,
      selection,
      totals: async () =>
        ok<{ totals: { grandTotalMinor: number }; currency: string }>(
          await get(base, storefront(tenant, { "x-cart-session": sessionRef })),
          "get checkout",
        ),
      complete: () =>
        post(`${base}/complete`, h, { sessionRef, idempotencyKey: `idem-${sessionRef}` }),
      pay: (body: object = { sessionRef }) => post(`${base}/payment`, h, body),
    };
  }

  /** A completed checkout whose payment has been opened — returns the intent id and the amount due. */
  async function paid(tenant: string, sessionRef: string, provider: string) {
    const checkout = await readyCheckout(tenant, sessionRef, provider);
    expect(checkout.selection.statusCode).toBe(200);
    ok(await checkout.complete(), "complete");
    const summary = await checkout.totals();
    const opened = ok<{
      paymentIntentId: string;
      provider: string;
      status: string;
      clientHandle?: string;
    }>(await checkout.pay(), "pay");
    return { checkout, opened, amountMinor: summary.totals.grandTotalMinor };
  }

  const intentOf = async (token: string, id: string) =>
    ok<{ status: string; provider: string; amountMinor: number; currency: string }>(
      await get(`/payment-intents/${id}`, admin(token)),
      "get intent",
    );

  /** A Paymob "transaction processed" callback, signed the way Paymob signs it, for the given merchant secret. */
  function signedCallback(input: {
    orderId: string;
    transactionId: number;
    amountCents: number;
    currency: string;
    secret: string;
    overrides?: Record<string, unknown>;
  }) {
    const obj: Record<string, unknown> = {
      id: input.transactionId,
      pending: false,
      amount_cents: input.amountCents,
      success: true,
      is_auth: false,
      is_capture: false,
      is_standalone_payment: true,
      is_voided: false,
      is_refunded: false,
      is_3d_secure: true,
      integration_id: 4097558,
      has_parent_transaction: false,
      order: { id: Number(input.orderId), merchant_order_id: "unsigned-ignored" },
      created_at: "2026-09-23T00:00:00.000000",
      currency: input.currency,
      source_data: { pan: "2346", type: "card", sub_type: "MasterCard" },
      error_occured: false,
      owner: 302852,
      ...input.overrides,
    };
    const raw = JSON.stringify({ type: "TRANSACTION", obj });
    const hmac = createHmac("sha512", input.secret)
      .update(concatenateSignedFields(obj) as string)
      .digest("hex");
    return { raw, hmac };
  }
  const deliver = (tenant: string, cb: { raw: string; hmac: string }, hmac = cb.hmac) =>
    app.inject({
      method: "POST",
      url: `/api/v1/payments/webhook/paymob?hmac=${hmac}`,
      headers: { "x-tenant-id": tenant, "content-type": "application/json" },
      payload: cb.raw,
    });

  const enableAll = (token: string, creds = CREDS.a) =>
    configureMerchant(token, {
      // Listed with the shopper's likely pick LAST on purpose — order is not a priority.
      enabledMethods: ["stripe", "cod", "paymob"],
      providerSettings: {
        paymob: { config: { region: "egy", integrationId: 4097558 }, credentials: creds },
      },
    });

  // ─────────────────────────────────────────────────────────────────────────────────────────────

  it("the merchant configures methods; the shopper is offered exactly those, with no credential anywhere", async () => {
    await seedProduct("tok-a");
    const configured = await enableAll("tok-a");
    expect(configured.statusCode).toBe(200);

    const offered = ok<{ methods: string[] }>(
      await get("/public/payment-methods", storefront("tenant-a")),
      "list methods",
    );
    const settings = await get("/payments/settings", admin("tok-a"));

    expect([...offered.methods].sort()).toEqual(["cod", "paymob", "stripe"]);
    for (const secret of ALL_SECRETS) {
      expect(configured.body).not.toContain(secret);
      expect(settings.body).not.toContain(secret);
    }
    expect(JSON.parse(settings.body)).toMatchObject({
      methods: {
        paymob: { configured: true, config: { region: "egy", integrationId: 4097558 } },
      },
    });
  });

  it.each(["stripe", "paymob", "cod"] as const)(
    "the shopper selecting %s at checkout invokes THAT adapter — through the checkout API",
    async (selected) => {
      await seedProduct("tok-a");
      await enableAll("tok-a");

      const { opened } = await paid("tenant-a", `sess-${selected}`, selected);

      expect(opened.provider).toBe(selected);
      const intent = await intentOf("tok-a", opened.paymentIntentId);
      expect(intent.provider).toBe(selected);
      const creates = calls.filter((c) => c.op === "createIntent").map((c) => c.provider);
      expect(creates).toEqual(selected === "cod" ? [] : [selected]);
      // COD is unpaid on creation; the online methods hand the shopper somewhere to pay.
      if (selected === "cod") expect(opened.clientHandle).toBeUndefined();
      else expect(opened.clientHandle).toBeDefined();
      expect(intent.status).toBe("created");
    },
  );

  it("a provider registered at composition time with NO core edit reaches the shopper end to end — configured, offered, selected, paid through, with that merchant's own credential", async () => {
    await seedProduct("tok-a");
    const configured = await configureMerchant("tok-a", {
      enabledMethods: ["stripe", ACME_KEY],
      providerSettings: {
        [ACME_KEY]: { config: { merchantCode: "M42" }, credentials: { apiKey: "ACME-KEY-OF-A" } },
      },
    });
    expect(configured.statusCode).toBe(200);
    expect(configured.body).not.toContain("ACME-KEY-OF-A");

    const offered = ok<{ methods: string[] }>(
      await get("/public/payment-methods", storefront("tenant-a")),
      "list methods",
    );
    expect([...offered.methods].sort()).toEqual([ACME_KEY, "stripe"]);

    const { opened } = await paid("tenant-a", "sess-acme", ACME_KEY);

    expect(opened.provider).toBe(ACME_KEY);
    expect(opened.clientHandle).toBe("https://pay.acme.example.test/M42");
    expect((await intentOf("tok-a", opened.paymentIntentId)).provider).toBe(ACME_KEY);
    expect(calls.filter((c) => c.op === "createIntent")).toEqual([
      { provider: ACME_KEY, op: "createIntent", tenantId: "tenant-a", secretKey: "ACME-KEY-OF-A" },
    ]);
    const settings = await get("/payments/settings", admin("tok-a"));
    expect(settings.body).not.toContain("ACME-KEY-OF-A");
    expect(JSON.parse(settings.body)).toMatchObject({
      methods: { [ACME_KEY]: { configured: true, config: { merchantCode: "M42" } } },
    });
  });

  it("a merchant cannot enable a method nobody registered, and the provider's own validation rules apply at the route", async () => {
    const unknown = await configureMerchant("tok-a", { enabledMethods: ["never-registered"] });
    const badConfig = await configureMerchant("tok-a", {
      enabledMethods: [ACME_KEY],
      providerSettings: {
        [ACME_KEY]: { config: { merchantCode: "nope" }, credentials: { apiKey: "k" } },
      },
    });

    expect(unknown.statusCode).toBe(422);
    expect(badConfig.statusCode).toBe(422);
  });

  it("the staff-recorded `manual` method is never offered, listed or enableable, and a shopper cannot select it (Ruling 8)", async () => {
    await seedProduct("tok-a");
    await enableAll("tok-a");

    const offered = ok<{ methods: string[] }>(
      await get("/public/payment-methods", storefront("tenant-a")),
      "list methods",
    );
    const settings = JSON.parse((await get("/payments/settings", admin("tok-a"))).body) as {
      enabledMethods: string[];
      methods: Record<string, unknown>;
    };
    const enableManual = await configureMerchant("tok-a", { enabledMethods: ["manual"] });
    const checkout = await readyCheckout("tenant-a", "sess-manual", "manual");

    expect(offered.methods).not.toContain("manual");
    expect(settings.enabledMethods).not.toContain("manual");
    expect(Object.keys(settings.methods)).not.toContain("manual");
    expect(enableManual.statusCode).toBe(422);
    expect(checkout.selection.statusCode).toBe(422);
  });

  it("the admin payment-intents route refuses `manual`: only a draft's checkout opens a staff-recorded payment (Ruling 8)", async () => {
    await seedProduct("tok-a");
    await enableAll("tok-a");
    const checkout = await readyCheckout("tenant-a", "sess-route-manual", "cod");
    ok(await checkout.complete(), "complete");
    const orderRef = ok<{ orderRef: string }>(
      await get(checkout.base, storefront("tenant-a", { "x-cart-session": "sess-route-manual" })),
      "get checkout",
    ).orderRef;

    const refused = await send(
      "POST",
      "/payment-intents",
      { ...admin("tok-a"), "idempotency-key": "route-manual-1" },
      { orderRef, provider: "manual" },
    );
    const allowed = await send(
      "POST",
      "/payment-intents",
      { ...admin("tok-a"), "idempotency-key": "route-cod-1" },
      { orderRef, provider: "cod" },
    );

    expect(refused.statusCode).toBe(422);
    expect(allowed.statusCode).toBe(201);
  });

  it("a method the merchant has not enabled cannot be selected — and nothing is chosen in its place", async () => {
    await seedProduct("tok-a");
    await configureMerchant("tok-a", { enabledMethods: ["stripe"] });

    const checkout = await readyCheckout("tenant-a", "sess-unoffered", "cod");

    expect(checkout.selection.statusCode).toBe(422);
    const session = await checkout.totals();
    expect(
      (session as unknown as { selectedPaymentMethod: string | null }).selectedPaymentMethod,
    ).toBeNull();
    expect(calls).toEqual([]);
  });

  it("initiating payment accepts no method or amount of its own — the body is strict", async () => {
    await seedProduct("tok-a");
    await enableAll("tok-a");
    const checkout = await readyCheckout("tenant-a", "sess-strict", "cod");
    ok(await checkout.complete(), "complete");

    const withProvider = await checkout.pay({ sessionRef: "sess-strict", provider: "stripe" });
    const withAmount = await checkout.pay({ sessionRef: "sess-strict", amountMinor: 1 });

    expect(withProvider.statusCode).toBe(422);
    expect(withAmount.statusCode).toBe(422);
    expect(calls).toEqual([]);
    // The one legitimate call opens COD — the method the shopper selected.
    const real = ok<{ provider: string }>(await checkout.pay(), "pay");
    expect(real.provider).toBe("cod");
  });

  it("cannot open payment before the checkout is completed, nor for someone else's session", async () => {
    await seedProduct("tok-a");
    await enableAll("tok-a");
    const checkout = await readyCheckout("tenant-a", "sess-early", "cod");

    const early = await checkout.pay();
    expect(early.statusCode).toBe(409);

    ok(await checkout.complete(), "complete");
    const stranger = await checkout.pay({ sessionRef: "someone-else" });
    expect(stranger.statusCode).toBe(404);
  });

  it("initiating twice resumes the same payment intent — no second charge is opened", async () => {
    await seedProduct("tok-a");
    await enableAll("tok-a");
    const { checkout, opened } = await paid("tenant-a", "sess-twice", "paymob");

    const again = ok<{ paymentIntentId: string }>(await checkout.pay(), "pay again");

    expect(again.paymentIntentId).toBe(opened.paymentIntentId);
    expect(calls.filter((c) => c.op === "createIntent")).toHaveLength(1);
  });

  describe("two merchants, two Paymob credentials", () => {
    it("each charge uses its own merchant's credential; a merchant cannot see the other's methods", async () => {
      await seedProduct("tok-a");
      await seedProduct("tok-b");
      await enableAll("tok-a", CREDS.a);
      await enableAll("tok-b", CREDS.b);

      await paid("tenant-a", "sess-a1", "paymob");
      await paid("tenant-b", "sess-b1", "paymob");
      await paid("tenant-a", "sess-a2", "paymob");

      expect(calls.filter((c) => c.op === "createIntent")).toEqual([
        expect.objectContaining({ tenantId: "tenant-a", secretKey: CREDS.a.secretKey }),
        expect.objectContaining({ tenantId: "tenant-b", secretKey: CREDS.b.secretKey }),
        expect.objectContaining({ tenantId: "tenant-a", secretKey: CREDS.a.secretKey }),
      ]);
    });

    it("a merchant that never configured Paymob cannot use it, however the request is shaped", async () => {
      await seedProduct("tok-a");
      await seedProduct("tok-b");
      await enableAll("tok-a", CREDS.a); // tenant-b has only the default (Stripe)

      const checkout = await readyCheckout("tenant-b", "sess-b-paymob", "paymob");

      expect(checkout.selection.statusCode).toBe(422);
      expect(calls).toEqual([]);
    });
  });

  describe("cash on delivery", () => {
    it("is unpaid until an explicit confirmed collection — and only that marks it paid", async () => {
      await seedProduct("tok-a");
      await enableAll("tok-a");
      const { opened, amountMinor } = await paid("tenant-a", "sess-cod", "cod");
      const id = opened.paymentIntentId;
      expect((await intentOf("tok-a", id)).status).toBe("created");

      // Neither a capture request nor a forged provider webhook settles it.
      expect((await post(`/payment-intents/${id}/capture`, admin("tok-a"), {})).statusCode).toBe(
        409,
      );
      const forged = await app.inject({
        method: "POST",
        url: "/api/v1/payments/webhook",
        headers: { "x-tenant-id": "tenant-a", "content-type": "application/json" },
        payload: { id: "evt_1", type: "payment_intent.succeeded", data: { object: { id } } },
      });
      expect(forged.statusCode).not.toBe(200);
      expect((await intentOf("tok-a", id)).status).toBe("created");

      // A wrong amount is refused.
      const short = await post(`/payment-intents/${id}/cod-collection`, admin("tok-a"), {
        collectedAmountMinor: amountMinor - 1,
        currency: "USD",
      });
      expect(short.statusCode).toBe(409);
      expect((await intentOf("tok-a", id)).status).toBe("created");

      // The explicit confirmation is what settles it.
      const collected = await post(`/payment-intents/${id}/cod-collection`, admin("tok-a"), {
        collectedAmountMinor: amountMinor,
        currency: "USD",
      });
      expect(collected.statusCode).toBe(200);
      expect((await intentOf("tok-a", id)).status).toBe("captured");
    });

    // Plan 3B (closes G-121). Opening the payment now tells Orders which payment belongs to the order,
    // so the order is at `payment_requested` with the intent as its `paymentRef` — the state a capture
    // needs to mark it paid. Before this link the order sat at `created` and every capture was refused.
    it("links the payment to its order, so the confirmed collection can mark the order paid", async () => {
      await seedProduct("tok-a");
      await enableAll("tok-a");
      const { checkout, opened, amountMinor } = await paid("tenant-a", "sess-cod-link", "cod");
      const id = opened.paymentIntentId;
      const orderRef = ok<{ orderRef: string }>(
        await get(checkout.base, storefront("tenant-a", { "x-cart-session": "sess-cod-link" })),
        "get checkout",
      ).orderRef;
      const readOrder = async () =>
        ok<{ status: string; paymentRef: string | null; history: readonly { type: string }[] }>(
          await get(`/orders/${orderRef}`, admin("tok-a")),
          "get order",
        );

      // 1. Initiating the payment linked it: the order carries the intent and sits at payment_requested.
      const linked = await readOrder();
      expect(linked.paymentRef).toBe(id);
      expect(linked.status).toBe("payment_requested");
      expect(linked.history.map((entry) => entry.type)).toEqual([
        "created",
        "confirmed",
        "awaiting_payment",
        "payment_requested",
      ]);

      // Opening the payment again (a double-click, a retry) resumes the same intent and changes nothing.
      const again = ok<{ paymentIntentId: string }>(await checkout.pay(), "pay again");
      expect(again.paymentIntentId).toBe(id);
      expect((await readOrder()).history).toHaveLength(4);

      // 2. The explicit, full-amount collection settles the intent.
      const collected = await post(`/payment-intents/${id}/cod-collection`, admin("tok-a"), {
        collectedAmountMinor: amountMinor,
        currency: "USD",
      });
      expect(collected.statusCode).toBe(200);
      expect((await intentOf("tok-a", id)).status).toBe("captured");

      // 3. The order is paid by the captured payment. In production the worker's PaymentCapturedConsumer
      // makes this call on the `payments.payment_intent.captured` event; the admin test pipeline runs no
      // event consumer, so the test makes the same MarkOrderPaid call the consumer makes.
      const markedPaid = await post(
        `/orders/${orderRef}/mark-paid`,
        { ...admin("tok-a"), "idempotency-key": "mark-paid-cod-link" },
        { paymentRef: id },
      );
      expect(markedPaid.statusCode).toBe(200);
      const settled = await readOrder();
      expect(settled.status).toBe("payment_received");
      expect(settled.paymentRef).toBe(id);
    });

    // G-126. Shopify lets staff cancel an order whose payment is still pending. Since Plan 3B a new COD
    // order waits at payment_requested, which the lifecycle used to refuse to cancel.
    it("cancels an unpaid order: the order is cancelled, its payment status is voided and its payment intent is cancelled", async () => {
      await seedProduct("tok-a");
      await enableAll("tok-a");
      const { checkout, opened, amountMinor } = await paid("tenant-a", "sess-cod-cancel", "cod");
      const id = opened.paymentIntentId;
      const orderRef = ok<{ orderRef: string }>(
        await get(checkout.base, storefront("tenant-a", { "x-cart-session": "sess-cod-cancel" })),
        "get checkout",
      ).orderRef;
      const readOrder = async () =>
        ok<{ status: string; paymentStatus: string }>(
          await get(`/orders/${orderRef}`, admin("tok-a")),
          "get order",
        );
      expect(await readOrder()).toMatchObject({
        status: "payment_requested",
        paymentStatus: "pending",
      });
      expect((await intentOf("tok-a", id)).status).toBe("created");

      const cancelled = await post(
        `/orders/${orderRef}/advance`,
        { ...admin("tok-a"), "idempotency-key": "cancel-cod-pending" },
        { toStatus: "cancelled" },
      );

      expect(cancelled.statusCode).toBe(200);
      expect(await readOrder()).toMatchObject({ status: "cancelled", paymentStatus: "voided" });
      expect((await intentOf("tok-a", id)).status).toBe("cancelled");

      // The cancelled order's cash can no longer be confirmed as collected.
      const collected = await post(`/payment-intents/${id}/cod-collection`, admin("tok-a"), {
        collectedAmountMinor: amountMinor,
        currency: "USD",
      });
      expect(collected.statusCode).not.toBe(200);
      expect((await intentOf("tok-a", id)).status).toBe("cancelled");
    });

    // G-129. The customer's card page must not stay open for an order that is gone.
    it.each(["advance", "cancel"])(
      "cancelling a card order through /%s cancels its payment at the provider, once",
      async (route) => {
        await seedProduct("tok-a");
        await enableAll("tok-a");
        const { opened } = await paid("tenant-a", `sess-card-${route}`, "stripe");
        const { items } = ok<{ items: { id: string }[] }>(
          await get("/orders", admin("tok-a")),
          "list orders",
        );
        const body =
          route === "advance"
            ? { toStatus: "cancelled" }
            : {
                attemptId: "0d000000-0000-4000-8000-00000000000e",
                reason: "customer",
                notifyCustomer: false,
                refund: "none",
              };
        const url = `/orders/${items[0]?.id ?? ""}/${route}`;
        ok(await post(url, admin("tok-a"), body), "cancel");

        expect(calls.filter((call) => call.op === "cancel")).toEqual([
          { provider: "stripe", op: "cancel", reference: "pi_stripe_1" },
        ]);
        expect((await intentOf("tok-a", opened.paymentIntentId)).status).toBe("cancelled");
      },
    );

    // G-130. Cancelling an order must not leave its fulfillment order open nor its stock held.
    it("cancelling an order with an open fulfillment cancels the fulfillment and puts the held stock back", async () => {
      await seedProduct("tok-a");
      await enableAll("tok-a");
      const { checkout } = await paid("tenant-a", "sess-cod-cleanup", "cod");
      const orderRef = ok<{ orderRef: string }>(
        await get(checkout.base, storefront("tenant-a", { "x-cart-session": "sess-cod-cleanup" })),
        "get checkout",
      ).orderRef;
      const product = productOf("tenant-a");
      const stock = async () => {
        const rows = ok<{ warehouseId: string; reserved: number; available: number }[]>(
          await get(`/products/${product.productId}/inventory`, admin("tok-a")),
          "product inventory",
        );
        const row = rows[0];
        if (row === undefined) throw new Error("no stock row");
        return row;
      };
      // Placing the order already holds its own unit (Plan 3C, G-114): that is the baseline the
      // cancellation must restore on top of.
      const placed = await stock();
      expect(placed.reserved).toBeGreaterThan(0);
      const before = { ...placed, reserved: 0, available: placed.available + placed.reserved };

      // Stock is held under the ORDER's id — exactly the reference Orders' own reservation uses.
      const held = await post("/inventory/reserve", admin("tok-a"), {
        productId: product.productId,
        variantId: product.variantId,
        warehouseId: before.warehouseId,
        quantity: 2,
        reference: orderRef,
      });
      expect(held.statusCode).toBe(201);
      expect(await stock()).toMatchObject({
        reserved: placed.reserved + 2,
        available: placed.available - 2,
      });

      // "Fulfill items": a fulfillment order is opened for the order.
      const opened = await post(
        "/fulfillments",
        { ...admin("tok-a"), "idempotency-key": "fulfill-cleanup" },
        // The order holds ONE unit of the product: creation now resolves the item against the order and
        // refuses more than it ordered (OVER_FULFILLMENT), whatever the extra stock hold above.
        { orderRef, items: [{ productRef: product.productId, quantity: 1 }] },
      );
      expect(opened.statusCode).toBe(201);
      const readFulfillment = async () =>
        ok<{ status: { value: string } | string }>(
          await get(`/orders/${orderRef}/fulfillment`, admin("tok-a")),
          "get fulfillment",
        );
      const statusOf = (value: { status: { value: string } | string }) =>
        typeof value.status === "string" ? value.status : value.status.value;
      expect(statusOf(await readFulfillment())).toBe("created");

      const cancelled = await post(
        `/orders/${orderRef}/advance`,
        { ...admin("tok-a"), "idempotency-key": "cancel-cod-cleanup" },
        { toStatus: "cancelled" },
      );

      expect(cancelled.statusCode).toBe(200);
      expect(statusOf(await readFulfillment())).toBe("cancelled");
      expect(await stock()).toMatchObject({
        reserved: before.reserved,
        available: before.available,
      });
    });

    it("does not cancel an order once it is paid, and leaves its captured payment alone", async () => {
      await seedProduct("tok-a");
      await enableAll("tok-a");
      const { checkout, opened, amountMinor } = await paid("tenant-a", "sess-cod-paid", "cod");
      const id = opened.paymentIntentId;
      const orderRef = ok<{ orderRef: string }>(
        await get(checkout.base, storefront("tenant-a", { "x-cart-session": "sess-cod-paid" })),
        "get checkout",
      ).orderRef;
      await post(`/payment-intents/${id}/cod-collection`, admin("tok-a"), {
        collectedAmountMinor: amountMinor,
        currency: "USD",
      });
      await post(
        `/orders/${orderRef}/mark-paid`,
        { ...admin("tok-a"), "idempotency-key": "mark-paid-cod-paid" },
        { paymentRef: id },
      );

      const refused = await post(
        `/orders/${orderRef}/advance`,
        { ...admin("tok-a"), "idempotency-key": "cancel-cod-paid" },
        { toStatus: "cancelled" },
      );

      expect(refused.statusCode).not.toBe(200);
      expect((await intentOf("tok-a", id)).status).toBe("captured");
      const order = ok<{ status: string; paymentStatus: string }>(
        await get(`/orders/${orderRef}`, admin("tok-a")),
        "get order",
      );
      expect(order).toMatchObject({ status: "payment_received", paymentStatus: "paid" });
    });

    // G-127. "Refund" on the order page moves money through Payments: a collected cash payment is
    // recorded as returned outside the platform (no provider is asked), and only then is the refund recorded
    // on the order's money record. The order's lifecycle status never changes (wave 3b-1a).
    it("refunds a collected COD order: the payment is refunded, the refund is recorded on the order, and the order says it can no longer be refunded", async () => {
      await seedProduct("tok-a");
      await enableAll("tok-a");
      const { checkout, opened, amountMinor } = await paid("tenant-a", "sess-cod-refund", "cod");
      const id = opened.paymentIntentId;
      const orderRef = ok<{ orderRef: string }>(
        await get(checkout.base, storefront("tenant-a", { "x-cart-session": "sess-cod-refund" })),
        "get checkout",
      ).orderRef;
      const readOrder = async () =>
        ok<{
          status: string;
          paymentStatus: string;
          refundable: boolean;
          canRefund: boolean;
          refundedMinor: number;
          refundableBalanceMinor: number;
          refunds: readonly { amountMinor: number; currency: string; source: string }[];
        }>(await get(`/orders/${orderRef}`, admin("tok-a")), "get order");
      const refund = (key: string) =>
        post(`/orders/${orderRef}/refund`, { ...admin("tok-a"), "idempotency-key": key }, {});

      // Unpaid: nothing to refund, and the order says so.
      expect((await readOrder()).refundable).toBe(false);
      expect((await refund("refund-unpaid")).statusCode).toBe(409);

      // The cash is collected (captured), but the order is not yet marked paid: still not refundable.
      await post(`/payment-intents/${id}/cod-collection`, admin("tok-a"), {
        collectedAmountMinor: amountMinor,
        currency: "USD",
      });
      expect((await refund("refund-not-marked")).statusCode).toBe(409);
      expect((await intentOf("tok-a", id)).status).toBe("captured");

      await post(
        `/orders/${orderRef}/mark-paid`,
        { ...admin("tok-a"), "idempotency-key": "mark-paid-cod-refund" },
        { paymentRef: id },
      );
      expect(await readOrder()).toMatchObject({
        status: "payment_received",
        paymentStatus: "paid",
        refundable: true,
        canRefund: true,
        refundedMinor: 0,
        refundableBalanceMinor: amountMinor,
        refunds: [],
      });

      // The refund: money first (Payments), then the order's money record. The lifecycle status stays put.
      const refunded = await refund("refund-1");
      expect(refunded.statusCode).toBe(200);
      expect(refunded.json()).toMatchObject({
        orderId: orderRef,
        status: "payment_received",
        refundedMinor: amountMinor,
      });
      expect((await intentOf("tok-a", id)).status).toBe("refunded");
      expect(await readOrder()).toMatchObject({
        status: "payment_received",
        paymentStatus: "refunded",
        refundable: false,
        canRefund: false,
        refundedMinor: amountMinor,
        refundableBalanceMinor: 0,
        refunds: [{ amountMinor, currency: "USD", source: "order_route" }],
      });

      // A second refund is refused (409 NOT_REFUNDABLE) and moves nothing.
      const again = await refund("refund-2");
      expect(again.statusCode).toBe(409);
      expect(again.json()).toMatchObject({ code: "NOT_REFUNDABLE" });
      expect((await intentOf("tok-a", id)).status).toBe("refunded");
      expect((await readOrder()).refunds).toHaveLength(1);
    });

    // Wave 3b-1a: the order route refunds only what is LEFT on the intent, so it works after a partial
    // refund made elsewhere (here the direct Payments route; in production the consumer records that one).
    it("refunds the remaining balance after a partial refund made through Payments, and the order shows the remainder", async () => {
      await seedProduct("tok-a");
      await enableAll("tok-a");
      const { checkout, opened, amountMinor } = await paid("tenant-a", "sess-cod-partial", "cod");
      const id = opened.paymentIntentId;
      const orderRef = ok<{ orderRef: string }>(
        await get(checkout.base, storefront("tenant-a", { "x-cart-session": "sess-cod-partial" })),
        "get checkout",
      ).orderRef;
      await post(`/payment-intents/${id}/cod-collection`, admin("tok-a"), {
        collectedAmountMinor: amountMinor,
        currency: "USD",
      });
      await post(
        `/orders/${orderRef}/mark-paid`,
        { ...admin("tok-a"), "idempotency-key": "mark-paid-cod-partial" },
        { paymentRef: id },
      );
      const partial = await post(
        `/payment-intents/${id}/refund`,
        { ...admin("tok-a"), "idempotency-key": "partial-direct" },
        { amountMinor: 1000, currency: "USD" },
      );
      expect(partial.statusCode).toBe(200);
      expect((await intentOf("tok-a", id)).status).toBe("partially_refunded");

      const before = ok<{ refundableBalanceMinor: number; canRefund: boolean }>(
        await get(`/orders/${orderRef}`, admin("tok-a")),
        "get order",
      );
      expect(before).toMatchObject({ refundableBalanceMinor: amountMinor - 1000, canRefund: true });

      const refunded = await post(
        `/orders/${orderRef}/refund`,
        { ...admin("tok-a"), "idempotency-key": "refund-remaining" },
        {},
      );
      expect(refunded.statusCode).toBe(200);
      expect(refunded.json()).toMatchObject({ refundedMinor: amountMinor - 1000 });
      expect((await intentOf("tok-a", id)).status).toBe("refunded");
    });

    // Plan 3B: the orders list and the order page show Shopify's two statuses — payment and fulfillment —
    // derived server-side, plus the customer name, item count and delivery method.
    it("shows payment and fulfillment status, customer name, item count and delivery method on the list and the order", async () => {
      await seedProduct("tok-a");
      await enableAll("tok-a");
      const { checkout, opened, amountMinor } = await paid("tenant-a", "sess-cod-status", "cod");
      const id = opened.paymentIntentId;
      const orderRef = ok<{ orderRef: string }>(
        await get(checkout.base, storefront("tenant-a", { "x-cart-session": "sess-cod-status" })),
        "get checkout",
      ).orderRef;
      interface Statuses {
        readonly paymentStatus: string;
        readonly fulfillmentStatus: string;
      }
      const listRow = async () => {
        const list = ok<{
          items: readonly (Statuses & Record<string, unknown> & { id: string })[];
        }>(await get("/orders?first=50", admin("tok-a")), "list orders");
        const row = list.items.find((item) => item.id === orderRef);
        if (row === undefined) throw new Error("order missing from the list");
        return row;
      };
      const detail = async () =>
        ok<
          Statuses & {
            orderNumber: string;
            paymentProvider: string | null;
            shippingMethod: string | null;
            items: readonly {
              productId: string;
              sku: string | null;
              variantTitle: string | null;
            }[];
          }
        >(await get(`/orders/${orderRef}`, admin("tok-a")), "get order");

      // A fresh cash-on-delivery order: payment pending, nothing fulfilled, and the list says who/what/how.
      expect(await listRow()).toMatchObject({
        orderNumber: "1001",
        // this guest checkout typed no recipient name, so the list labels the guest by their email (Plan 3D)
        customerName: "sess-cod-status@example.com",
        itemCount: 1,
        shippingMethod: "standard",
        paymentStatus: "pending",
        fulfillmentStatus: "unfulfilled",
      });
      const fresh = await detail();
      expect(fresh).toMatchObject({
        orderNumber: "1001",
        paymentStatus: "pending",
        fulfillmentStatus: "unfulfilled",
        paymentProvider: "cod",
        shippingMethod: "standard",
      });
      expect(fresh.items[0]).toHaveProperty("sku");
      expect(fresh.items[0]).toHaveProperty("variantTitle");

      // Fulfillment does not wait for payment: opening one makes it "in progress" while payment is still pending.
      const opening = await post(
        "/fulfillments",
        { ...admin("tok-a"), "idempotency-key": "open-fulfillment-status" },
        { orderRef, items: [{ productRef: fresh.items[0]?.productId, quantity: 1 }] },
      );
      expect(opening.statusCode).toBe(201);
      expect(await listRow()).toMatchObject({
        paymentStatus: "pending",
        fulfillmentStatus: "in_progress",
      });
      expect(await detail()).toMatchObject({
        paymentStatus: "pending",
        fulfillmentStatus: "in_progress",
      });

      // The confirmed collection and the payment completion turn payment to "paid"; fulfillment is unchanged.
      ok(
        await post(`/payment-intents/${id}/cod-collection`, admin("tok-a"), {
          collectedAmountMinor: amountMinor,
          currency: "USD",
        }),
        "collect",
      );
      ok(
        await post(
          `/orders/${orderRef}/mark-paid`,
          { ...admin("tok-a"), "idempotency-key": "mark-paid-status" },
          { paymentRef: id },
        ),
        "mark paid",
      );
      expect(await listRow()).toMatchObject({
        paymentStatus: "paid",
        fulfillmentStatus: "in_progress",
      });
      expect(await detail()).toMatchObject({
        paymentStatus: "paid",
        fulfillmentStatus: "in_progress",
      });
    });

    it("another merchant's staff cannot confirm a collection for it", async () => {
      await seedProduct("tok-a");
      await enableAll("tok-a");
      const { opened, amountMinor } = await paid("tenant-a", "sess-cod-x", "cod");

      const attempt = await post(
        `/payment-intents/${opened.paymentIntentId}/cod-collection`,
        admin("tok-b"),
        { collectedAmountMinor: amountMinor, currency: "USD" },
      );

      expect(attempt.statusCode).toBe(404);
      expect((await intentOf("tok-a", opened.paymentIntentId)).status).toBe("created");
    });
  });

  describe("Paymob webhook: signature and idempotency", () => {
    async function paidPaymob(tenant: string, token: string, creds: typeof CREDS.a, ref: string) {
      await seedProduct(token);
      await enableAll(token, creds);
      const { opened, amountMinor } = await paid(tenant, ref, "paymob");
      const order = calls.filter((c) => c.op === "createIntent").length; // placeholder for clarity
      void order;
      // The provider id Paymob would later sign as `order.id` is the double's last-issued order id.
      const orderId = String(paymobOrderSeq);
      return { opened, amountMinor, orderId };
    }

    it("a genuinely signed callback captures the payment; a redelivery is a recorded duplicate", async () => {
      const { opened, amountMinor, orderId } = await paidPaymob(
        "tenant-a",
        "tok-a",
        CREDS.a,
        "sess-wh1",
      );
      const cb = signedCallback({
        orderId,
        transactionId: 192036465,
        amountCents: amountMinor,
        currency: "USD",
        secret: CREDS.a.hmacSecret,
      });

      const first = await deliver("tenant-a", cb);
      const second = await deliver("tenant-a", cb);

      expect(first.statusCode).toBe(200);
      expect((first.json() as { duplicate: boolean }).duplicate).toBe(false);
      expect((second.json() as { duplicate: boolean }).duplicate).toBe(true);
      expect((await intentOf("tok-a", opened.paymentIntentId)).status).toBe("captured");
    });

    it.each(["advance", "cancel"])(
      "records a payment made after staff cancelled the order through /%s, and the order stays cancelled",
      async (route) => {
        const { opened, amountMinor, orderId } = await paidPaymob(
          "tenant-a",
          "tok-a",
          CREDS.a,
          `sess-late-${route}`,
        );
        const { items } = ok<{ items: { id: string }[] }>(
          await get("/orders", admin("tok-a")),
          "list orders",
        );
        const order = `/orders/${items[0]?.id ?? ""}`;
        const body =
          route === "advance"
            ? { toStatus: "cancelled" }
            : {
                attemptId: "0d000000-0000-4000-8000-00000000000d",
                reason: "customer",
                notifyCustomer: false,
                refund: "none",
              };
        ok(await post(`${order}/${route}`, admin("tok-a"), body), "cancel");
        expect((await intentOf("tok-a", opened.paymentIntentId)).status).toBe("cancelled");

        const cb = signedCallback({
          orderId,
          transactionId: 777,
          amountCents: amountMinor,
          currency: "USD",
          secret: CREDS.a.hmacSecret,
        });
        const first = await deliver("tenant-a", cb);
        const again = await deliver("tenant-a", cb);

        expect(first.statusCode).toBe(200);
        expect((again.json() as { duplicate: boolean }).duplicate).toBe(true);
        expect((await intentOf("tok-a", opened.paymentIntentId)).status).toBe("captured");
        // Only the payment's own event may tell the order (no consumer runs here): staff still cannot.
        const byStaff = await post(
          `${order}/mark-paid`,
          { ...admin("tok-a"), "idempotency-key": `late-${route}` },
          { paymentRef: opened.paymentIntentId },
        );
        expect(byStaff.statusCode).toBe(409);
        expect(ok<{ status: string }>(await get(order, admin("tok-a")), "order").status).toBe(
          "cancelled",
        );
      },
    );

    it("rejects a wrong signature, a tampered body, and a missing hmac — before recording anything", async () => {
      const { opened, amountMinor, orderId } = await paidPaymob(
        "tenant-a",
        "tok-a",
        CREDS.a,
        "sess-wh2",
      );
      const cb = signedCallback({
        orderId,
        transactionId: 1,
        amountCents: amountMinor,
        currency: "USD",
        secret: CREDS.a.hmacSecret,
      });
      const tampered = { raw: cb.raw.replace('"success":true', '"success":false'), hmac: cb.hmac };

      expect((await deliver("tenant-a", cb, "0".repeat(128))).statusCode).toBe(401);
      expect((await deliver("tenant-a", tampered)).statusCode).toBe(401);
      const missing = await app.inject({
        method: "POST",
        url: "/api/v1/payments/webhook/paymob",
        headers: { "x-tenant-id": "tenant-a", "content-type": "application/json" },
        payload: cb.raw,
      });
      expect(missing.statusCode).toBeGreaterThanOrEqual(400);
      expect((await intentOf("tok-a", opened.paymentIntentId)).status).toBe("created");
    });

    it("a callback signed with merchant A's secret is rejected when delivered to merchant B", async () => {
      await seedProduct("tok-b");
      await enableAll("tok-b", CREDS.b);
      const a = await paidPaymob("tenant-a", "tok-a", CREDS.a, "sess-wh-a");
      const cb = signedCallback({
        orderId: a.orderId,
        transactionId: 2,
        amountCents: a.amountMinor,
        currency: "USD",
        secret: CREDS.a.hmacSecret,
      });

      const replayedAtB = await deliver("tenant-b", cb);

      expect(replayedAtB.statusCode).toBe(401);
      expect((await intentOf("tok-a", a.opened.paymentIntentId)).status).toBe("created");
    });

    it("rejects a validly signed callback whose signed amount is not the intent's amount", async () => {
      const { opened, amountMinor, orderId } = await paidPaymob(
        "tenant-a",
        "tok-a",
        CREDS.a,
        "sess-wh3",
      );
      const cb = signedCallback({
        orderId,
        transactionId: 3,
        amountCents: amountMinor - 1,
        currency: "USD",
        secret: CREDS.a.hmacSecret,
      });

      const response = await deliver("tenant-a", cb);

      expect(response.statusCode).toBe(409);
      expect((await intentOf("tok-a", opened.paymentIntentId)).status).toBe("created");
    });

    it("correlates on the SIGNED order id, never the unsigned merchant_order_id", async () => {
      const first = await paidPaymob("tenant-a", "tok-a", CREDS.a, "sess-wh4a");
      const second = await paidPaymob("tenant-a", "tok-a", CREDS.a, "sess-wh4b");
      // A callback for the FIRST order, with the unsigned merchant_order_id pointed at the second.
      const cb = signedCallback({
        orderId: first.orderId,
        transactionId: 4,
        amountCents: first.amountMinor,
        currency: "USD",
        secret: CREDS.a.hmacSecret,
        overrides: { order: { id: Number(first.orderId), merchant_order_id: second.orderId } },
      });

      expect((await deliver("tenant-a", cb)).statusCode).toBe(200);

      expect((await intentOf("tok-a", first.opened.paymentIntentId)).status).toBe("captured");
      expect((await intentOf("tok-a", second.opened.paymentIntentId)).status).toBe("created");
    });

    it("a failed attempt is recorded but leaves the intent open for the customer to retry", async () => {
      const { opened, amountMinor, orderId } = await paidPaymob(
        "tenant-a",
        "tok-a",
        CREDS.a,
        "sess-wh5",
      );
      const failed = signedCallback({
        orderId,
        transactionId: 5,
        amountCents: amountMinor,
        currency: "USD",
        secret: CREDS.a.hmacSecret,
        overrides: { success: false },
      });

      expect((await deliver("tenant-a", failed)).statusCode).toBe(200);
      expect((await intentOf("tok-a", opened.paymentIntentId)).status).toBe("created");
    });

    it("a refund reaches Paymob under the merchant's own credential, addressed by the signed transaction id", async () => {
      const { opened, amountMinor, orderId } = await paidPaymob(
        "tenant-a",
        "tok-a",
        CREDS.a,
        "sess-wh6",
      );
      await deliver(
        "tenant-a",
        signedCallback({
          orderId,
          transactionId: 777,
          amountCents: amountMinor,
          currency: "USD",
          secret: CREDS.a.hmacSecret,
        }),
      );

      const refund = await send(
        "POST",
        `/payment-intents/${opened.paymentIntentId}/refund`,
        { ...admin("tok-a"), "idempotency-key": "refund-1" },
        { amountMinor: 100, currency: "USD" },
      );

      expect(refund.statusCode).toBe(200);
      expect(calls.filter((c) => c.op === "refund")).toEqual([
        expect.objectContaining({ secretKey: CREDS.a.secretKey, reference: "777" }),
      ]);
    });
  });

  it("no merchant credential appears in any log line the pipeline emitted", async () => {
    await seedProduct("tok-a");
    await enableAll("tok-a");
    await configureMerchant("tok-a", {
      providerSettings: {
        paymob: { config: { region: "atlantis", integrationId: 1 }, credentials: CREDS.a },
      },
    });
    await paid("tenant-a", "sess-logs", "paymob");
    await deliver(
      "tenant-a",
      signedCallback({
        orderId: String(paymobOrderSeq),
        transactionId: 9,
        amountCents: 1,
        currency: "USD",
        secret: CREDS.a.hmacSecret,
      }),
    );

    expect(logLines.length).toBeGreaterThan(0);
    for (const line of logLines) {
      for (const secret of [...ALL_SECRETS, CREDS.a.publicKey]) expect(line).not.toContain(secret);
    }
  });
});
