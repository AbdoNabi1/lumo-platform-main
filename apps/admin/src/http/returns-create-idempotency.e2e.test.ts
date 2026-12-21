import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryAuditTrail } from "../infrastructure/in-memory-audit-trail";
import { createAdminHttpApi } from "./server";

/**
 * Wave 3b-1b-3 / T2a: the REAL admin HTTP server WITH the generic transport idempotency cache and claim store wired,
 * proving `POST /returns` bypasses that cache (it is registered without `idempotent: true`) and the DOMAIN owns replay:
 * a refused 409 is never pinned to the key, a reused key with a changed body is a conflict (never a cached 201).
 */
const staff: AuthenticatedIdentity = { id: "staff-1", kind: "staff", roles: ["admin"] };
const clock: Clock = { now: () => new Date("2026-12-10T00:00:00.000Z") };
const authed = {
  authorization: "Bearer good",
  "x-tenant-id": "t-1",
  "content-type": "application/json",
};

function fakes() {
  const cacheStore = new Map<string, unknown>();
  const claims = new Set<string>();
  const cache: Cache = {
    get: async <T>(k: string) => (cacheStore.get(k) as T | undefined) ?? null,
    set: async (k, v) => void cacheStore.set(k, JSON.parse(JSON.stringify(v))),
    delete: async (k) => void cacheStore.delete(k),
    has: async (k) => cacheStore.has(k),
  };
  const idempotencyKeys: IdempotencyKeyStore = {
    claim: async (key): Promise<IdempotencyClaim | null> => {
      if (claims.has(key)) return null;
      claims.add(key);
      return { key, token: "t", release: async () => claims.delete(key) };
    },
  };
  const rateLimiter: RateLimiter = {
    consume: async () => ({ allowed: true, remaining: 99, retryAfterMs: 0 }),
  };
  const authenticator: Authenticator = {
    verify: async (token) => (token === "good" ? staff : null),
  };
  return { cache, cacheStore, idempotencyKeys, rateLimiter, authenticator };
}

describe("POST /returns idempotency (transport cache enabled)", () => {
  let app: FastifyInstance;
  let cacheStore: Map<string, unknown>;

  beforeAll(async () => {
    const f = fakes();
    cacheStore = f.cacheStore;
    app = await createAdminHttpApi({
      serializer: new InMemoryEventSerializer(),
      idGenerator: { generate: () => crypto.randomUUID() },
      clock,
      auditTrail: new InMemoryAuditTrail(),
      authenticator: f.authenticator,
      rateLimiter: f.rateLimiter,
      idempotencyKeys: f.idempotencyKeys,
      responseCache: f.cache,
    });
  });
  afterAll(async () => {
    await app.close();
  });

  async function placeOrder(quantity: number): Promise<{ orderId: string; line: string }> {
    const placed = await app.inject({
      method: "POST",
      url: "/api/v1/orders",
      headers: authed,
      payload: {
        customerRef: "customer-1",
        currency: "USD",
        items: [{ productId: "p-1", name: "Toy Wagon", unitPriceAmountMinor: 1999, quantity }],
        shippingAddress: { line1: "1 Main St", city: "Town", postalCode: "12345", country: "US" },
      },
    });
    const orderId = placed.json().orderId as string;
    const loaded = await app.inject({
      method: "GET",
      url: `/api/v1/orders/${orderId}`,
      headers: authed,
    });
    return { orderId, line: (loaded.json().items as { id: string }[])[0]?.id ?? "" };
  }

  const create = (
    orderId: string,
    line: string,
    quantity: number,
    key?: string,
    reasonCode = "defective",
  ) =>
    app.inject({
      method: "POST",
      url: "/api/v1/returns",
      headers: { ...authed, ...(key === undefined ? {} : { "idempotency-key": key }) },
      payload: { orderRef: orderId, items: [{ orderItemRef: line, quantity, reasonCode }] },
    });

  const returnsOf = async (orderId: string): Promise<number> =>
    (
      (
        await app.inject({
          method: "GET",
          url: `/api/v1/orders/${orderId}/returns`,
          headers: authed,
        })
      ).json().items as unknown[]
    ).length;

  it("the same key and the same body answers 200 with the same return and exactly one return exists", async () => {
    expect.hasAssertions();
    const { orderId, line } = await placeOrder(3);
    const first = await create(orderId, line, 2, "key-a");
    const again = await create(orderId, line, 2, "key-a");
    expect(first.statusCode).toBe(201);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toMatchObject({ returnId: first.json().returnId, replay: true });
    expect(await returnsOf(orderId)).toBe(1);
  });

  it("the same key with a DIFFERENT body is 409 RETURN_SUBMISSION_CONFLICT — never a cached 201", async () => {
    expect.hasAssertions();
    const { orderId, line } = await placeOrder(3);
    const first = await create(orderId, line, 1, "key-b");
    const changed = await create(orderId, line, 2, "key-b");
    expect(changed.statusCode).toBe(409);
    expect(changed.json()).toMatchObject({
      code: "RETURN_SUBMISSION_CONFLICT",
      details: { returnId: first.json().returnId },
    });
    expect(await returnsOf(orderId)).toBe(1);
  });

  it("no key: two identical requests create two returns while capacity remains", async () => {
    expect.hasAssertions();
    const { orderId, line } = await placeOrder(3);
    const a = await create(orderId, line, 1);
    const b = await create(orderId, line, 1);
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(a.json().returnId).not.toBe(b.json().returnId);
    expect(await returnsOf(orderId)).toBe(2);
  });

  it("a partial create repeated with one key while capacity remains creates ONE return and replays it", async () => {
    expect.hasAssertions();
    const { orderId, line } = await placeOrder(5);
    const results = [];
    for (let i = 0; i < 3; i += 1) results.push(await create(orderId, line, 2, "key-partial"));
    expect(results.map((r) => r.statusCode)).toEqual([201, 200, 200]);
    expect(new Set(results.map((r) => r.json().returnId)).size).toBe(1);
    expect(await returnsOf(orderId)).toBe(1);
  });

  it("a refused 409 is NOT pinned to the key: after the cause is fixed the same key succeeds", async () => {
    expect.hasAssertions();
    const { orderId, line } = await placeOrder(1);
    const refused = await create(orderId, line, 2, "key-fix");
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe("RETURN_QUANTITY_EXCEEDED");
    const fixed = await create(orderId, line, 1, "key-fix");
    expect(fixed.statusCode).toBe(201);
    expect(await returnsOf(orderId)).toBe(1);
    // and nothing about this route was written to the transport response cache
    expect([...cacheStore.keys()].some((k) => k.includes("key-fix"))).toBe(false);
  });

  it("concurrent requests with one key create ONE return: one 201 and the other a 200 replay (or a retryable in-flight refusal, never two returns)", async () => {
    expect.hasAssertions();
    const { orderId, line } = await placeOrder(5);
    const [a, b] = await Promise.all([
      create(orderId, line, 2, "key-race"),
      create(orderId, line, 2, "key-race"),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 201]);
    expect(a.json().returnId).toBe(b.json().returnId);
    expect(await returnsOf(orderId)).toBe(1);
  });
});
