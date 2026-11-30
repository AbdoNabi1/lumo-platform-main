import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { RateLimitDecision, RateLimiter } from "@platform/contracts";
import {
  EDGE_SECRET,
  SHOP,
  buildEdgeApp,
  edgeBody,
  sendSigned,
  type EdgeAppOptions,
} from "./testing/tracking-edge-harness";
import { signEdgeRequest } from "./tracking-edge-signature";

/**
 * Release hardening: page views must never throttle shopping. `POST /public/tracking/collect` has its own per-shop
 * bucket (default 3000/min) plus a per-visitor-address backstop (120/min); neither touches the shared public bucket
 * (300/min per shop) that catalog, cart and checkout calls draw on. Counting is real here (a fixed-window limiter),
 * so these tests fail if collect ever spends the shared budget.
 */
beforeEach(() => {
  expect.hasAssertions();
});

class CountingLimiter implements RateLimiter {
  readonly keys: string[] = [];
  private readonly counts = new Map<string, number>();
  consume(key: string, limit: number): Promise<RateLimitDecision> {
    this.keys.push(key);
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    return Promise.resolve({
      allowed: count <= limit,
      remaining: Math.max(0, limit - count),
      retryAfterMs: count <= limit ? 0 : 30_000,
    });
  }
}

const apps: FastifyInstance[] = [];
async function boot(options: EdgeAppOptions = {}) {
  const limiter = new CountingLimiter();
  const built = await buildEdgeApp({ rateLimiter: limiter, ...options });
  apps.push(built.app);
  return { ...built, limiter };
}
afterAll(async () => {
  await Promise.all(apps.map((app) => app.close()));
});

/** A shopping read that uses the shared public bucket (any public route without its own bucket). */
const catalog = (app: FastifyInstance) =>
  app.inject({
    method: "GET",
    url: "/api/v1/public/products",
    headers: { "x-tenant-id": SHOP },
  });

/** A distinct visitor address per call, so the per-visitor backstop is not what is being tested. */
const visitor = (n: number) => `198.51.${Math.floor(n / 250)}.${n % 250}`;
const withIp = (ip: string) => {
  const body = edgeBody();
  (body["client"] as { ip: string }).ip = ip;
  return body;
};

describe("collect traffic never throttles catalog / cart / checkout", () => {
  it("350 collects for one shop (over the shared 300/min) do not 429 a catalog call for the same shop", async () => {
    const { app } = await boot();
    for (let i = 0; i < 350; i += 1) {
      expect((await sendSigned(app, withIp(visitor(i)))).statusCode).toBe(202);
    }
    expect((await catalog(app)).statusCode).not.toBe(429);
  });

  it("collect spends none of the shared budget: all 300 shopping calls still fit after 350 collects", async () => {
    const { app } = await boot();
    for (let i = 0; i < 350; i += 1) await sendSigned(app, withIp(visitor(i)));
    for (let i = 0; i < 300; i += 1) {
      expect((await catalog(app)).statusCode).not.toBe(429);
    }
    expect((await catalog(app)).statusCode).toBe(429); // control: the shared bucket is real and is 300
  });

  it("counts collect under its own per-shop key and never under the shared public key", async () => {
    const { app, limiter } = await boot();
    await sendSigned(app, withIp(visitor(1)));
    const collectKeys = new Set(limiter.keys);
    expect([...collectKeys].some((key) => key.includes(":public:"))).toBe(false);
    expect(collectKeys.has(`rl:${SHOP}:tracking-collect`)).toBe(true);
    // the per-peer failure brake counts only refused signatures: an authentic request never touches it
    expect(
      [...collectKeys].some((key) => key.startsWith(`rl:${SHOP}:tracking-collect:peer:`)),
    ).toBe(false);
    await catalog(app);
    expect(limiter.keys.some((key) => key.startsWith(`rl:${SHOP}:public:`))).toBe(true);
  });
});

describe("collect's own limits", () => {
  it("answers 429 for collect only once the per-shop limit is used (TRACKING_COLLECT_RATE_LIMIT_PER_MINUTE)", async () => {
    const { app } = await boot({ collectRateLimitPerMinute: 5 });
    for (let i = 0; i < 5; i += 1) {
      expect((await sendSigned(app, withIp(visitor(i)))).statusCode).toBe(202);
    }
    const refused = await sendSigned(app, withIp(visitor(99)));
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ code: "RATE_LIMITED" });
    expect(refused.headers["retry-after"]).toBeDefined();
    expect((await catalog(app)).statusCode).not.toBe(429);
  });

  it("defaults to 3000 a minute per shop when nothing is configured", async () => {
    const spent: Array<Parameters<RateLimiter["consume"]>> = [];
    const spy: RateLimiter = {
      consume: (...args) => {
        spent.push(args);
        return Promise.resolve({ allowed: true, remaining: 1, retryAfterMs: 0 });
      },
    };
    const { app } = await boot({ rateLimiter: spy });
    await sendSigned(app, withIp(visitor(1)));
    const shop = spent.find(([key]) => key === `rl:${SHOP}:tracking-collect`);
    expect(shop?.[1]).toBe(3000);
  });

  it("backstops one visitor address at 120 a minute without limiting other visitors", async () => {
    const { app } = await boot();
    for (let i = 0; i < 120; i += 1) {
      expect((await sendSigned(app, withIp("203.0.113.50"))).statusCode).toBe(202);
    }
    const refused = await sendSigned(app, withIp("203.0.113.50"));
    expect(refused.statusCode).toBe(429);
    expect((await sendSigned(app, withIp("203.0.113.51"))).statusCode).toBe(202);
    expect((await catalog(app)).statusCode).not.toBe(429);
  });

  it("does not spend the visitor backstop on an unsigned request (a stranger cannot burn a visitor's budget)", async () => {
    const { app } = await boot();
    const raw = JSON.stringify(withIp("203.0.113.60"));
    for (let i = 0; i < 130; i += 1) {
      const res = await app.inject({
        method: "POST",
        url: "/api/v1/public/tracking/collect",
        headers: {
          "content-type": "application/json",
          "x-tenant-id": SHOP,
          "x-mb-ts": "1",
          "x-mb-sig": signEdgeRequest(`${EDGE_SECRET}x`, 1, raw),
        },
        payload: raw,
      });
      expect(res.statusCode).toBe(401);
    }
    expect((await sendSigned(app, withIp("203.0.113.60"))).statusCode).toBe(202);
  });

  it("a limiter that throws does not fail an authentic collect, nor turn a forged one into a 5xx", async () => {
    const down: RateLimiter = { consume: () => Promise.reject(new Error("redis down")) };
    const { app } = await boot({ rateLimiter: down });
    expect((await sendSigned(app, withIp("203.0.113.70"))).statusCode).toBe(202);
    expect(
      (await sendSigned(app, withIp("203.0.113.70"), { secret: `${EDGE_SECRET}-wrong` }))
        .statusCode,
    ).toBe(401);
  });
});

describe("invalid signatures never spend the authenticated shop budget (A4)", () => {
  const forged = (app: FastifyInstance, remoteAddress: string, tenantHeader: string = SHOP) =>
    sendSigned(app, withIp("203.0.113.80"), {
      secret: `${EDGE_SECRET}-wrong`,
      remoteAddress,
      tenantHeader,
    });

  it("a stranger who knows the shop id cannot exhaust the shop's collect budget with bad signatures", async () => {
    const { app, limiter } = await boot({ collectRateLimitPerMinute: 5 });
    for (let i = 0; i < 40; i += 1) {
      const res = await forged(app, "198.51.100.66");
      expect([401, 429]).toContain(res.statusCode);
    }
    // none of the forged calls reached the shop-wide key ...
    expect(limiter.keys.filter((key) => key === `rl:${SHOP}:tracking-collect`)).toEqual([]);
    // ... so the storefront's authentic events (from its own address) all still fit, up to the shop budget
    for (let i = 0; i < 5; i += 1) {
      expect(
        (await sendSigned(app, withIp(visitor(i)), { remoteAddress: "192.0.2.10" })).statusCode,
      ).toBe(202);
    }
    // control: the shop budget is real (5)
    expect(
      (await sendSigned(app, withIp(visitor(9)), { remoteAddress: "192.0.2.10" })).statusCode,
    ).toBe(429);
  });

  it("a wrong-tenant signed body or a missing signature spends nothing either", async () => {
    const { app, limiter } = await boot({ collectRateLimitPerMinute: 5 });
    expect((await sendSigned(app, withIp("203.0.113.81"), { signature: null })).statusCode).toBe(
      401,
    );
    expect(
      (await sendSigned(app, withIp("203.0.113.81"), { tenantHeader: "other-shop" })).statusCode,
    ).toBe(403);
    expect(limiter.keys.filter((key) => key === `rl:${SHOP}:tracking-collect`)).toEqual([]);
    expect(limiter.keys.filter((key) => key === "rl:other-shop:tracking-collect")).toEqual([]);
  });

  it("the failure brake is per peer: one abusive address is refused alone, others are not", async () => {
    // peer failure allowance = 2 x the shop budget = 6
    const { app } = await boot({ collectRateLimitPerMinute: 3 });
    for (let i = 0; i < 6; i += 1) {
      expect((await forged(app, "198.51.100.66")).statusCode).toBe(401);
    }
    const refused = await forged(app, "198.51.100.66");
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ code: "RATE_LIMITED" });
    expect(refused.headers["retry-after"]).toBeDefined();
    // another address (the real storefront) is untouched, and so is shopping
    expect(
      (await sendSigned(app, withIp(visitor(1)), { remoteAddress: "192.0.2.10" })).statusCode,
    ).toBe(202);
    expect((await catalog(app)).statusCode).not.toBe(429);
  });

  it("a visitor over its own allowance is refused without spending the shop budget", async () => {
    const { app, limiter } = await boot({ collectRateLimitPerMinute: 1_000 });
    for (let i = 0; i < 121; i += 1) await sendSigned(app, withIp("203.0.113.90"));
    const shopSpends = limiter.keys.filter((key) => key === `rl:${SHOP}:tracking-collect`).length;
    expect(shopSpends).toBe(120); // the 121st was refused by the visitor backstop before the shop key
  });

  it("an authentic event is counted once on the shop key, after the visitor backstop, and never on the brake", async () => {
    const { app, limiter } = await boot();
    expect((await sendSigned(app, withIp(visitor(2)))).statusCode).toBe(202);
    expect(limiter.keys.filter((key) => key === `rl:${SHOP}:tracking-collect`)).toHaveLength(1);
    const order = limiter.keys.map((key) =>
      key.includes(":peer:") ? "peer" : key.includes(":ip:") ? "visitor" : "shop",
    );
    expect(order).toEqual(["visitor", "shop"]);
  });
});

/**
 * Whole-branch re-review Q1: behind ONE connecting proxy the attacker and the storefront share a connecting
 * address (and Fastify does not trust forwarded headers). The brake counts only refused signatures, so a flood of
 * forged requests can never refuse or starve an authentic one from the same peer.
 */
describe("a forged flood from a shared connecting peer never starves authentic capture (Q1)", () => {
  const PEER = "192.0.2.10";
  const peerKey = `rl:${SHOP}:tracking-collect:peer:${PEER}`;
  const shopKey = `rl:${SHOP}:tracking-collect`;
  const viaProxy = (n: number) => ({ "x-forwarded-for": `198.51.100.${n}` });

  it("forged requests answer 401 and then 429; the next authentic one from the same peer is 202 and published", async () => {
    // shop budget 3 => the brake allows 6 refused signatures a minute per peer
    const { app, limiter, published } = await boot({ collectRateLimitPerMinute: 3 });
    const forgedStatuses: number[] = [];
    for (let i = 0; i < 6; i += 1) {
      const res = await sendSigned(app, withIp("203.0.113.80"), {
        secret: `${EDGE_SECRET}-wrong`,
        remoteAddress: PEER,
        extraHeaders: viaProxy(i + 1),
      });
      forgedStatuses.push(res.statusCode);
    }
    expect(forgedStatuses).toEqual([401, 401, 401, 401, 401, 401]);
    const refused = await sendSigned(app, withIp("203.0.113.80"), {
      secret: `${EDGE_SECRET}-wrong`,
      remoteAddress: PEER,
      extraHeaders: viaProxy(7),
    });
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ code: "RATE_LIMITED" });
    // the forged traffic spent nothing of the shop's budget
    expect(limiter.keys.filter((key) => key === shopKey)).toEqual([]);

    const authentic = await sendSigned(app, withIp(visitor(1)), {
      remoteAddress: PEER,
      extraHeaders: viaProxy(8),
    });
    expect(authentic.statusCode).toBe(202);
    expect(published).toHaveLength(1);
    expect(limiter.keys.filter((key) => key === shopKey)).toHaveLength(1);
    // a forwarded-for value neither splits nor widens the brake: one key, the connecting peer
    expect([...new Set(limiter.keys.filter((key) => key.includes(":peer:")))]).toEqual([peerKey]);
    expect(limiter.keys.filter((key) => key === peerKey)).toHaveLength(7); // the authentic one never counted
  });

  it("an exhausted brake never refuses a valid signature: authentic requests run to the shop budget alone", async () => {
    const { app, published } = await boot({ collectRateLimitPerMinute: 3 });
    for (let i = 0; i < 12; i += 1) {
      await sendSigned(app, withIp("203.0.113.81"), {
        secret: `${EDGE_SECRET}-wrong`,
        remoteAddress: PEER,
        extraHeaders: viaProxy(i),
      });
    }
    for (let i = 0; i < 3; i += 1) {
      const res = await sendSigned(app, withIp(visitor(i)), {
        remoteAddress: PEER,
        extraHeaders: viaProxy(i),
      });
      expect(res.statusCode).toBe(202);
    }
    expect(published).toHaveLength(3);
    // control: the SHOP budget (3), not the brake, is what refuses the next authentic request
    const over = await sendSigned(app, withIp(visitor(9)), { remoteAddress: PEER });
    expect(over.statusCode).toBe(429);
    expect(published).toHaveLength(3);
  });

  it("a missing signature counts in the brake like a forged one", async () => {
    const { app, limiter } = await boot({ collectRateLimitPerMinute: 1 });
    // brake allowance 2: two unsigned requests, then refused
    const statuses: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      statuses.push(
        (
          await sendSigned(app, withIp("203.0.113.82"), {
            signature: null,
            remoteAddress: PEER,
            extraHeaders: viaProxy(i),
          })
        ).statusCode,
      );
    }
    expect(statuses).toEqual([401, 401, 429]);
    expect(limiter.keys.filter((key) => key === peerKey)).toHaveLength(3);
    expect(limiter.keys.filter((key) => key === shopKey)).toEqual([]);
  });
});
