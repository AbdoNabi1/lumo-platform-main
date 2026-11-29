import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import type { Cache, IdempotencyKeyStore, RateLimiter } from "@platform/contracts";
import { HealthRegistry } from "@platform/health";
import type { Logger } from "@platform/utils";
import { InProcessRateLimiter } from "./degraded-rate-limiter";
import { defineRoute } from "./route";
import { createHttpServer, registerRoutes, type HttpServerDeps } from "./server";
import { headerTenantResolver } from "./tenant-resolution";

/**
 * A public route may own its per-tenant bucket (`rateLimit`): its traffic is counted there and NEVER in the shared
 * public bucket (`rl:<tenant>:public:<ip>`) that catalog, cart and checkout calls draw on, and only that route is
 * answered 429 when its own limit is exceeded.
 */
const logger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => logger,
};

const cache: Cache = {
  get: async () => null,
  set: async () => undefined,
  delete: async () => undefined,
} as unknown as Cache;
const idempotencyKeys: IdempotencyKeyStore = {
  claim: async () => null,
} as unknown as IdempotencyKeyStore;

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function build(options: {
  readonly sharedLimit: number;
  readonly collectLimit: number;
  readonly limiter?: RateLimiter;
  readonly keys?: string[];
}): Promise<FastifyInstance> {
  const inner = options.limiter ?? new InProcessRateLimiter();
  const limiter: RateLimiter = {
    consume: async (key, limit, windowMs) => {
      options.keys?.push(key);
      return inner.consume(key, limit, windowMs);
    },
  };
  const deps: HttpServerDeps = {
    logger,
    idGenerator: { generate: () => crypto.randomUUID() },
    authenticator: { verify: async () => null },
    guard: { ensure: async () => null },
    tenantResolvers: [headerTenantResolver],
    rateLimiter: limiter,
    rateLimit: { limit: options.sharedLimit, windowMs: 60_000 },
    idempotencyKeys,
    responseCache: cache,
    health: new HealthRegistry(),
    api: { title: "t", description: "t" },
  };
  const app = createHttpServer(deps);
  await registerRoutes(app, deps, [
    defineRoute({
      method: "GET",
      path: "/catalog",
      version: 1,
      permission: "catalog:read",
      public: true,
      summary: "Public: catalog",
      schema: {},
      handle: async () => ({ status: 200, body: { items: [] } }),
    }),
    defineRoute({
      method: "POST",
      path: "/collect",
      version: 1,
      permission: "tracking:collect",
      public: true,
      rateLimit: { bucket: "tracking-collect", limit: options.collectLimit },
      summary: "Public: collect",
      schema: {},
      handle: async () => ({ status: 202, body: { ok: true } }),
    }),
  ]);
  await app.ready();
  apps.push(app);
  return app;
}

const tenant = { "x-tenant-id": "t-1" };
const catalog = (app: FastifyInstance) =>
  app.inject({ method: "GET", url: "/api/v1/catalog", headers: tenant });
const collect = (app: FastifyInstance, headers: Record<string, string> = tenant) =>
  app.inject({ method: "POST", url: "/api/v1/collect", headers, payload: {} });

describe("a public route with its own rate-limit bucket", () => {
  it("never consumes the shared public bucket: collect traffic over the shared limit leaves catalog at 200", async () => {
    const app = await build({ sharedLimit: 5, collectLimit: 1_000 });
    for (let i = 0; i < 40; i += 1) expect((await collect(app)).statusCode).toBe(202);
    for (let i = 0; i < 5; i += 1) expect((await catalog(app)).statusCode).toBe(200);
    expect((await catalog(app)).statusCode).toBe(429); // the shared bucket itself still limits catalog
  });

  it("answers 429 for collect only once its own limit is used, while catalog keeps working", async () => {
    const app = await build({ sharedLimit: 100, collectLimit: 3 });
    for (let i = 0; i < 3; i += 1) expect((await collect(app)).statusCode).toBe(202);
    const refused = await collect(app);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ code: "RATE_LIMITED" });
    expect(refused.headers["retry-after"]).toBeDefined();
    expect((await catalog(app)).statusCode).toBe(200);
  });

  it("keys the bucket per tenant and bucket name, not per caller address or the shared key", async () => {
    const keys: string[] = [];
    const app = await build({ sharedLimit: 100, collectLimit: 100, keys });
    await collect(app);
    await collect(app, { "x-tenant-id": "t-2" });
    expect(keys).toEqual(["rl:t-1:tracking-collect", "rl:t-2:tracking-collect"]);
  });

  it("limits one tenant without touching another tenant's bucket", async () => {
    const app = await build({ sharedLimit: 100, collectLimit: 2 });
    await collect(app);
    await collect(app);
    expect((await collect(app)).statusCode).toBe(429);
    expect((await collect(app, { "x-tenant-id": "t-2" })).statusCode).toBe(202);
  });

  it("falls back to the in-process limiter at half the limit when the port is down (public contract)", async () => {
    const down: RateLimiter = {
      consume: async () => {
        throw new Error("redis down");
      },
    };
    const app = await build({ sharedLimit: 100, collectLimit: 4, limiter: down });
    expect((await collect(app)).statusCode).toBe(202);
    expect((await collect(app)).statusCode).toBe(202);
    expect((await collect(app)).statusCode).toBe(429);
  });
});
