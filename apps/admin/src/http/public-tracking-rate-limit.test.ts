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

  it("a limiter that throws does not fail collect inside the handler (the transport already degrades public routes)", async () => {
    let calls = 0;
    const flaky: RateLimiter = {
      consume: () => {
        calls += 1;
        // The transport call (first) works; the handler's visitor backstop call (second) fails.
        return calls % 2 === 1
          ? Promise.resolve({ allowed: true, remaining: 9, retryAfterMs: 0 })
          : Promise.reject(new Error("redis down"));
      },
    };
    const { app } = await boot({ rateLimiter: flaky });
    expect((await sendSigned(app, withIp("203.0.113.70"))).statusCode).toBe(202);
  });
});
