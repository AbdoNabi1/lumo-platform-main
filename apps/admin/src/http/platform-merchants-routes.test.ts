import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { RoleTableAccessControl } from "@platform/auth";
import type {
  AuthenticatedIdentity,
  Cache,
  ClaimsAuthenticator,
  IdGenerator,
  IdempotencyKeyStore,
  RateLimiter,
} from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { WiredLicensing } from "@platform/licensing";
import type { PlatformMerchantPage, PlatformOverview } from "@platform/tenancy";
import {
  ok,
  unavailable,
  type PlatformMerchantFactsPort,
  type StoreFacts,
} from "../application/platform/merchant-facts";
import type { PlatformMerchant360 } from "../application/platform/merchant-360";
import { PLATFORM_ONLY_FORBIDDEN_MESSAGE } from "./platform-only";
import { createAdminHttpApi, type AdminHttpDeps } from "./server";
import {
  API,
  PASSWORD,
  PLATFORM,
  bootMultiTenant,
  seedBasicPlan,
  type Store,
} from "./testing/multi-tenant-signup";
import { signUpFixtureStore } from "./testing/platform-signup-fixture";

/**
 * PA-1 Task 2 — `GET /platform/merchants` and `GET /platform/overview`. Part 1 drives the REAL multi-mode
 * pipeline (real sign-up, real role table, a real platform admin token). Part 2 fakes the claim to reach
 * principals sign-up cannot mint (viewers) and the single-mode deployment. Layer: application. No Postgres.
 */

const OPS_EMAIL = "ops@morbeh.test";
const sent: { to: string; subject: string; text: string }[] = [];
const UNKNOWN_ID = "00000000-0000-4000-8000-0000000000ff";
const NOT_FOUND_BODY = {
  code: "NOT_FOUND",
  message: "Merchant not found",
  retryable: false,
  fields: [],
};

/** A fake facts port: every merchant gets its own product count, and each call is recorded. */
function recordingFacts(): { readonly port: PlatformMerchantFactsPort; readonly calls: string[] } {
  const calls: string[] = [];
  const seen: string[] = [];
  const port: PlatformMerchantFactsPort = {
    read: (merchantId): Promise<StoreFacts> => {
      calls.push(merchantId);
      if (!seen.includes(merchantId)) seen.push(merchantId);
      return Promise.resolve({
        siteType: ok("store"),
        currency: ok("EGP"),
        timezone: ok("Africa/Cairo"),
        staffCount: ok(1),
        lastStaffSignInAt: ok(null),
        ordersPlaced: ok(0),
        lastOrderAt: ok(null),
        productCount: ok(seen.indexOf(merchantId) + 1),
        customerCount: ok(0),
        enabledPaymentMethods: unavailable("not_configured"),
        enabledCarriers: ok([]),
        themePublished: ok(false),
        shippingZoneCount: ok(0),
      });
    },
  };
  return { port, calls };
}
const facts = recordingFacts();

describe("platform merchants and overview (real sign-up, real role table)", () => {
  let app: FastifyInstance;
  let licensing: WiredLicensing;
  let platformToken: string;
  let alpha: Store;
  let beta: Store;
  let amal: Store;

  const headers = (token: string, extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    ...extra,
  });
  const get = (token: string, url: string, extra: Record<string, string> = {}) =>
    app.inject({ method: "GET", url: `${API}${url}`, headers: headers(token, extra) });
  const post = (token: string, url: string, payload: unknown = {}, extra = {}) =>
    app.inject({
      method: "POST",
      url: `${API}${url}`,
      headers: headers(token, {
        "idempotency-key": `k-${url}-${JSON.stringify(payload)}`,
        ...extra,
      }),
      payload: payload as object,
    });
  const merchants = async (query = ""): Promise<PlatformMerchantPage> => {
    const res = await get(platformToken, `/platform/merchants${query}`);
    expect(res.statusCode).toBe(200);
    return res.json<PlatformMerchantPage>();
  };
  const ids = (page: PlatformMerchantPage) => page.items.map((row) => row.id);

  beforeAll(async () => {
    ({ app, licensing } = await bootMultiTenant({
      serializer: new InMemoryEventSerializer(),
      accessControl: new RoleTableAccessControl(),
      extraDeps: {
        bootstrapOwner: { email: OPS_EMAIL, password: PASSWORD },
        platformMerchantFacts: facts.port,
        staffInviteEmailSender: {
          send: (message) => {
            sent.push({ to: message.to, subject: message.subject, text: message.text });
            return Promise.resolve();
          },
        },
      },
    }));
    await seedBasicPlan(licensing);
    alpha = await signUpFixtureStore(app, {
      storeName: "Alpha Store",
      email: "owner@alpha.test",
      remoteAddress: "10.0.0.1",
    });
    beta = await signUpFixtureStore(app, {
      storeName: "Beta Café",
      email: "owner@beta.test",
      remoteAddress: "10.0.0.2",
    });
    amal = await signUpFixtureStore(app, {
      storeName: "متجر الأمل",
      email: "owner@amal.test",
      remoteAddress: "10.0.0.3",
    });
    const login = await app.inject({
      method: "POST",
      url: `${API}/public/auth/staff/login`,
      headers: { "content-type": "application/json", "x-tenant-id": PLATFORM },
      payload: { email: OPS_EMAIL, password: PASSWORD },
    });
    expect(login.statusCode).toBe(200);
    platformToken = login.json<{ accessToken: string }>().accessToken;
  });
  afterAll(async () => {
    await app.close();
  });

  it("P1: lists every signed-up store newest first with the six-key row and the owner email", async () => {
    expect.hasAssertions();
    const page = await merchants();
    expect(page.items).toHaveLength(3);
    expect(page.total).toBe(3);
    expect(page.pageInfo.hasNextPage).toBe(false);
    // The fixed test clock gives every store the same createdAt, so id DESC orders them.
    expect(ids(page)).toEqual([amal.tenantId, beta.tenantId, alpha.tenantId].sort().reverse());
    for (const row of page.items) {
      expect(Object.keys(row).sort()).toEqual(
        ["createdAt", "id", "name", "ownerEmail", "slug", "status"].sort(),
      );
      expect(row.status).toBe("active");
      expect(row.createdAt).toBe("2026-10-16T00:00:00.000Z");
    }
    const byId = new Map(page.items.map((row) => [row.id, row]));
    expect(byId.get(alpha.tenantId)?.ownerEmail).toBe("owner@alpha.test");
    expect(byId.get(beta.tenantId)?.ownerEmail).toBe("owner@beta.test");
    expect(byId.get(amal.tenantId)?.ownerEmail).toBe("owner@amal.test");
    expect(byId.get(alpha.tenantId)?.name).toBe("Alpha Store");
  });

  it("P2: pages with the opaque cursor, same total, no overlap", async () => {
    expect.hasAssertions();
    const first = await merchants("?limit=2");
    expect(first.items).toHaveLength(2);
    expect(first.pageInfo.hasNextPage).toBe(true);
    expect(first.total).toBe(3);
    const after = first.pageInfo.endCursor;
    if (after === null) throw new Error("endCursor missing");
    const second = await merchants(`?limit=2&after=${encodeURIComponent(after)}`);
    expect(second.items).toHaveLength(1);
    expect(second.pageInfo.hasNextPage).toBe(false);
    expect(second.total).toBe(3);
    expect(new Set([...ids(first), ...ids(second)]).size).toBe(3);
  });

  it("P3: finds a store by name fragment, any case, or by slug", async () => {
    expect.hasAssertions();
    for (const q of ["alp", "ALPHA", "alpha-store"]) {
      const page = await merchants(`?q=${encodeURIComponent(q)}`);
      expect(ids(page)).toEqual([alpha.tenantId]);
      expect(page.total).toBe(1);
    }
  });

  it("P4: finds the Arabic-named store by name fragments", async () => {
    expect.hasAssertions();
    for (const q of ["الأمل", "متجر"]) {
      expect(ids(await merchants(`?q=${encodeURIComponent(q)}`))).toEqual([amal.tenantId]);
    }
  });

  it("P5: an owner email finds exactly that store, trimmed and case-insensitive", async () => {
    expect.hasAssertions();
    for (const q of ["owner@alpha.test", " Owner@Alpha.Test ", "OWNER@ALPHA.TEST"]) {
      const page = await merchants(`?q=${encodeURIComponent(q)}`);
      expect(ids(page)).toEqual([alpha.tenantId]);
      expect(page.total).toBe(1);
    }
  });

  it("P6: an unknown email gives an empty page with a null cursor", async () => {
    expect.hasAssertions();
    const page = await merchants(`?q=${encodeURIComponent("missing@nowhere.test")}`);
    expect(page).toEqual({
      items: [],
      pageInfo: { hasNextPage: false, endCursor: null },
      total: 0,
    });
  });

  it("P7: an invited teammate's email finds nothing (owner-only rule)", async () => {
    expect.hasAssertions();
    const invited = await post(alpha.token, "/staff/invitations", {
      email: "teammate@alpha.test",
      role: "operator",
    });
    expect(invited.statusCode).toBe(201);
    // The fixed test clock stamps owner and teammate alike, and a tie goes to the smaller email, so the
    // teammate's address must sort after the owner's ("o" < "t") for this to model a later invitation.
    expect(sent.some((mail) => mail.to === "teammate@alpha.test")).toBe(true);
    const page = await merchants(`?q=${encodeURIComponent("teammate@alpha.test")}`);
    expect(page.items).toEqual([]);
    expect(page.total).toBe(0);
    // ...while the owner's row is unchanged by the teammate.
    expect((await merchants()).items.find((row) => row.id === alpha.tenantId)?.ownerEmail).toBe(
      "owner@alpha.test",
    );
  });

  it("NFC: a decomposed é in the query matches the composed name", async () => {
    expect.hasAssertions();
    expect(ids(await merchants("?q=caf%65%CC%81"))).toEqual([beta.tenantId]);
    expect(ids(await merchants("?q=CAF%C3%89"))).toEqual([beta.tenantId]);
  });

  it("an empty or blank q is the same as no q; q is trimmed", async () => {
    expect.hasAssertions();
    const all = ids(await merchants());
    expect(ids(await merchants("?q="))).toEqual(all);
    expect(ids(await merchants("?q=%20%20"))).toEqual(all);
    expect(ids(await merchants("?q=%20Alpha%20"))).toEqual([alpha.tenantId]);
  });

  it("P17 and the other validation failures answer 422 VALIDATION naming the field", async () => {
    expect.hasAssertions();
    const cases: readonly [string, string][] = [
      ["?limit=500", "limit"],
      ["?limit=0", "limit"],
      ["?limit=101", "limit"],
      ["?limit=abc", "limit"],
      ["?limit=1.5", "limit"],
      ["?limit=", "limit"],
      ["?status=deleted", "status"],
      [`?q=${"a".repeat(201)}`, "q"],
      ["?after=", "after"],
      [`?after=${"a".repeat(513)}`, "after"],
      ["?after=not-a-cursor", "after"],
    ];
    for (const [query, field] of cases) {
      const res = await get(platformToken, `/platform/merchants${query}`);
      expect(res.statusCode, query).toBe(422);
      const body = res.json<{ code: string; fields: { field: string }[] }>();
      expect(body.code).toBe("VALIDATION");
      expect(body.fields.map((issue) => issue.field)).toContain(field);
    }
    expect((await get(platformToken, `/platform/merchants?q=${"😀".repeat(100)}`)).statusCode).toBe(
      200,
    );
    expect((await get(platformToken, `/platform/merchants?q=${"😀".repeat(201)}`)).statusCode).toBe(
      422,
    );
  });

  it("P18: the platform tenant never appears as a merchant", async () => {
    expect.hasAssertions();
    const page = await merchants("?limit=100");
    expect(page.items.some((row) => row.id === PLATFORM)).toBe(false);
  });

  it("P16: POST /platform/merchants is not a route (404)", async () => {
    expect.hasAssertions();
    expect((await post(platformToken, "/platform/merchants")).statusCode).toBe(404);
  });

  it("P15: no token is 401 on both routes", async () => {
    expect.hasAssertions();
    for (const url of ["/platform/merchants", "/platform/overview"]) {
      const res = await app.inject({
        method: "GET",
        url: `${API}${url}`,
        headers: { "x-tenant-id": PLATFORM },
      });
      expect(res.statusCode).toBe(401);
    }
  });

  it("P11: a merchant owner (role admin, so *:* passes the permission) is stopped by the pin: 403", async () => {
    expect.hasAssertions();
    for (const url of ["/platform/merchants", "/platform/overview"]) {
      const variants: Record<string, string>[] = [
        {},
        { "x-tenant-id": PLATFORM },
        { "x-tenant-id": beta.tenantId },
      ];
      for (const extra of variants) {
        const res = await get(alpha.token, url, extra);
        expect(res.statusCode, `${url} ${JSON.stringify(extra)}`).toBe(403);
        expect(res.json<{ code: string; message: string }>()).toMatchObject({
          code: "FORBIDDEN",
          message: PLATFORM_ONLY_FORBIDDEN_MESSAGE,
        });
      }
    }
  });

  it("P8: suspending a store moves it between the status filters", async () => {
    expect.hasAssertions();
    expect((await merchants("?status=suspended")).total).toBe(0);
    const suspended = await post(platformToken, `/tenants/${beta.tenantId}/suspend`);
    expect(suspended.statusCode).toBe(200);
    const off = await merchants("?status=suspended");
    expect(ids(off)).toEqual([beta.tenantId]);
    expect(off.total).toBe(1);
    const on = await merchants("?status=active");
    expect(on.total).toBe(2);
    expect(ids(on)).not.toContain(beta.tenantId);
  });

  it("P9: the overview counts by status and lists the newest stores", async () => {
    expect.hasAssertions();
    const res = await get(platformToken, "/platform/overview");
    expect(res.statusCode).toBe(200);
    const overview = res.json<PlatformOverview>();
    expect(overview.total).toBe(3);
    expect(overview.byStatus).toEqual({ active: 2, suspended: 1, cancelled: 0 });
    expect(overview.newest).toHaveLength(3);
    expect(overview.newest.map((row) => row.id)).toEqual(ids(await merchants()));
    expect(overview.newest.find((row) => row.id === beta.tenantId)?.status).toBe("suspended");
  });

  it("H1: the platform admin reads one merchant's 360 with that merchant's own facts", async () => {
    expect.hasAssertions();
    const before = facts.calls.length;
    const res = await get(platformToken, `/platform/merchants/${alpha.tenantId}`);
    expect(res.statusCode).toBe(200);
    const body = res.json<PlatformMerchant360>();
    expect(body.profile).toMatchObject({
      id: alpha.tenantId,
      name: "Alpha Store",
      status: "active",
    });
    expect(body.owner).toEqual({ email: "owner@alpha.test" });
    expect(body.domains.status).toBe("ok");
    expect(body.facts.productCount.status).toBe("ok");
    expect(body.facts.customDomainVerified).toEqual({ status: "ok", value: false });
    expect(body.setup.siteType).toBe("store");
    expect(facts.calls.slice(before)).toEqual([alpha.tenantId]);
  });

  it("H2: the platform tenant id as the merchant is a 404, not a 422 or a 403", async () => {
    expect.hasAssertions();
    const before = facts.calls.length;
    const res = await get(platformToken, `/platform/merchants/${PLATFORM}`);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual(NOT_FOUND_BODY);
    expect(facts.calls).toHaveLength(before);
  });

  it("H3 and H4: an unknown UUID and a non-UUID are the same 404", async () => {
    expect.hasAssertions();
    const before = facts.calls.length;
    for (const id of [UNKNOWN_ID, "not-a-uuid"]) {
      const res = await get(platformToken, `/platform/merchants/${id}`);
      expect(res.statusCode, id).toBe(404);
      expect(res.json(), id).toEqual(NOT_FOUND_BODY);
    }
    expect(facts.calls).toHaveLength(before);
  });

  it("H5: ids that could be probes are refused by the schema with 422 VALIDATION", async () => {
    expect.hasAssertions();
    const probes = ["a%20b", "'%3B%20DROP", "a".repeat(65)];
    for (const id of probes) {
      const res = await get(platformToken, `/platform/merchants/${id}`);
      expect(res.statusCode, id).toBe(422);
      expect(res.json<{ code: string }>().code).toBe("VALIDATION");
    }
  });

  it("H6: a merchant admin is 403 on any merchant id, with or without a forged header", async () => {
    expect.hasAssertions();
    const before = facts.calls.length;
    for (const target of [beta.tenantId, alpha.tenantId]) {
      const variants: Record<string, string>[] = [
        {},
        { "x-tenant-id": PLATFORM },
        { "x-tenant-id": beta.tenantId },
      ];
      for (const extra of variants) {
        const res = await get(alpha.token, `/platform/merchants/${target}`, extra);
        expect(res.statusCode, `${target} ${JSON.stringify(extra)}`).toBe(403);
        expect(res.json<{ message: string }>().message).toBe(PLATFORM_ONLY_FORBIDDEN_MESSAGE);
      }
    }
    expect(facts.calls).toHaveLength(before);
  });

  it("H9: no token is 401", async () => {
    expect.hasAssertions();
    const res = await app.inject({
      method: "GET",
      url: `${API}/platform/merchants/${alpha.tenantId}`,
      headers: { "x-tenant-id": PLATFORM },
    });
    expect(res.statusCode).toBe(401);
  });
});

describe("P10: more than five stores (own boot, own population)", () => {
  let app: FastifyInstance;
  let token: string;
  const signedUp: string[] = [];

  beforeAll(async () => {
    const booted = await bootMultiTenant({
      serializer: new InMemoryEventSerializer(),
      accessControl: new RoleTableAccessControl(),
      extraDeps: { bootstrapOwner: { email: OPS_EMAIL, password: PASSWORD } },
    });
    app = booted.app;
    await seedBasicPlan(booted.licensing);
    for (let n = 1; n <= 7; n += 1) {
      const store = await signUpFixtureStore(app, {
        storeName: `Shop ${String(n)}`,
        email: `owner${String(n)}@shop.test`,
        remoteAddress: `10.0.0.${String(n)}`,
      });
      signedUp.push(store.tenantId);
    }
    const login = await app.inject({
      method: "POST",
      url: `${API}/public/auth/staff/login`,
      headers: { "content-type": "application/json", "x-tenant-id": PLATFORM },
      payload: { email: OPS_EMAIL, password: PASSWORD },
    });
    token = login.json<{ accessToken: string }>().accessToken;
  });
  afterAll(async () => {
    await app.close();
  });

  it("counts all seven, lists the newest five, and they equal merchants?limit=5", async () => {
    expect.hasAssertions();
    const auth = { authorization: `Bearer ${token}` };
    const overview = (
      await app.inject({ method: "GET", url: `${API}/platform/overview`, headers: auth })
    ).json<PlatformOverview>();
    expect(overview.total).toBe(7);
    expect(overview.byStatus).toEqual({ active: 7, suspended: 0, cancelled: 0 });
    expect(overview.newest).toHaveLength(5);
    for (const row of overview.newest) expect(signedUp).toContain(row.id);
    const page = (
      await app.inject({
        method: "GET",
        url: `${API}/platform/merchants?limit=5`,
        headers: auth,
      })
    ).json<PlatformMerchantPage>();
    expect(overview.newest.map((row) => row.id)).toEqual(page.items.map((row) => row.id));
  });
});

describe("claimed principals: viewers and single mode", () => {
  const TENANT = "tenant-local";
  const principals: Record<string, { identity: AuthenticatedIdentity; tenant: string }> = {
    "platform-admin": {
      identity: { id: "p-admin", kind: "staff", roles: ["admin"] },
      tenant: TENANT,
    },
    "platform-viewer": {
      identity: { id: "p-viewer", kind: "staff", roles: ["viewer"] },
      tenant: TENANT,
    },
    "merchant-admin": {
      identity: { id: "m-admin", kind: "staff", roles: ["admin"] },
      tenant: "t-merchant",
    },
    "merchant-viewer": {
      identity: { id: "m-viewer", kind: "staff", roles: ["viewer"] },
      tenant: "t-merchant",
    },
  };

  function harness(options: { readonly multi: boolean }): AdminHttpDeps {
    const cache: Cache = {
      get: () => Promise.resolve(null),
      set: () => Promise.resolve(),
      delete: () => Promise.resolve(),
      has: () => Promise.resolve(false),
    };
    const idempotencyKeys: IdempotencyKeyStore = {
      claim: (key) => Promise.resolve({ key, token: "t", release: () => Promise.resolve(true) }),
    };
    const rateLimiter: RateLimiter = {
      consume: () => Promise.resolve({ allowed: true, remaining: 99, retryAfterMs: 0 }),
    };
    const authenticator: ClaimsAuthenticator = {
      verify: (token) => Promise.resolve(principals[token]?.identity ?? null),
      verifyWithClaims: (token) => {
        const entry = principals[token];
        return Promise.resolve(
          entry === undefined
            ? null
            : { principal: entry.identity, claims: { tenant_id: entry.tenant } },
        );
      },
    };
    const idGenerator: IdGenerator = { generate: () => crypto.randomUUID() };
    return {
      serializer: new InMemoryEventSerializer(),
      idGenerator,
      clock: { now: () => new Date("2026-10-01T00:00:00.000Z") },
      authenticator,
      rateLimiter,
      idempotencyKeys,
      responseCache: cache,
      accessControl: new RoleTableAccessControl(),
      tenantId: TENANT,
      ...(options.multi
        ? {
            tenantMode: "multi" as const,
            tenantGate: { availability: () => Promise.resolve("active" as const) },
          }
        : {}),
    };
  }

  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    while (apps.length > 0) await apps.pop()?.close();
  });
  async function boot(multi: boolean) {
    const app = await createAdminHttpApi(harness({ multi }));
    apps.push(app);
    return app;
  }
  const call = (app: FastifyInstance, token: string, url: string, extra = {}) =>
    app.inject({
      method: "GET",
      url: `${API}${url}`,
      headers: { authorization: `Bearer ${token}`, ...extra },
    });

  it("P13: a platform viewer lacks platform:read (403)", async () => {
    expect.hasAssertions();
    const app = await boot(true);
    for (const url of ["/platform/merchants", "/platform/overview"]) {
      const res = await call(app, "platform-viewer", url);
      expect(res.statusCode).toBe(403);
      expect(res.json<{ code: string }>().code).toBe("FORBIDDEN");
    }
  });

  it("P12: a merchant viewer is refused too (403)", async () => {
    expect.hasAssertions();
    const app = await boot(true);
    for (const url of ["/platform/merchants", "/platform/overview"]) {
      expect((await call(app, "merchant-viewer", url)).statusCode).toBe(403);
    }
  });

  it("P11: a merchant admin, even naming the platform in a header, stays 403 (the claim wins)", async () => {
    expect.hasAssertions();
    const app = await boot(true);
    const variants: Record<string, string>[] = [{}, { "x-tenant-id": TENANT }];
    for (const extra of variants) {
      const res = await call(app, "merchant-admin", "/platform/merchants", extra);
      expect(res.statusCode).toBe(403);
    }
  });

  it("H8: a platform viewer and a merchant viewer are 403 on the 360", async () => {
    expect.hasAssertions();
    const app = await boot(true);
    for (const token of ["platform-viewer", "merchant-viewer", "merchant-admin"]) {
      const res = await call(app, token, `/platform/merchants/${UNKNOWN_ID}`);
      expect(res.statusCode, token).toBe(403);
      expect(res.json<{ code: string }>().code).toBe("FORBIDDEN");
    }
  });

  it("the platform admin gets a 404 for an unknown merchant on the 360", async () => {
    expect.hasAssertions();
    const app = await boot(true);
    const res = await call(app, "platform-admin", `/platform/merchants/${UNKNOWN_ID}`);
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual(NOT_FOUND_BODY);
  });

  it("H7: single mode answers 503 PLATFORM_MODE_OFF on the 360 before any read", async () => {
    expect.hasAssertions();
    const app = await boot(false);
    const res = await call(app, "platform-admin", `/platform/merchants/${UNKNOWN_ID}`, {
      "x-tenant-id": TENANT,
    });
    expect(res.statusCode).toBe(503);
    expect(res.json<{ code: string }>().code).toBe("PLATFORM_MODE_OFF");
  });

  it("the platform admin reads an empty directory: 200 with zero counts", async () => {
    expect.hasAssertions();
    const app = await boot(true);
    const merchantsRes = await call(app, "platform-admin", "/platform/merchants");
    expect(merchantsRes.statusCode).toBe(200);
    expect(merchantsRes.json()).toEqual({
      items: [],
      pageInfo: { hasNextPage: false, endCursor: null },
      total: 0,
    });
    const overviewRes = await call(app, "platform-admin", "/platform/overview");
    expect(overviewRes.statusCode).toBe(200);
    expect(overviewRes.json()).toEqual({
      total: 0,
      byStatus: { active: 0, suspended: 0, cancelled: 0 },
      newest: [],
    });
  });

  it("P14: single mode answers 503 PLATFORM_MODE_OFF to the platform admin on both routes", async () => {
    expect.hasAssertions();
    const app = await boot(false);
    for (const url of ["/platform/merchants", "/platform/overview"]) {
      const res = await call(app, "platform-admin", url, { "x-tenant-id": TENANT });
      expect(res.statusCode).toBe(503);
      expect(res.json<{ code: string }>().code).toBe("PLATFORM_MODE_OFF");
    }
  });
});

describe("platform:read through the real role table", () => {
  const access = new RoleTableAccessControl();
  const principal = (roles: readonly string[], kind: "staff" | "customer" = "staff") => ({
    id: "s",
    kind,
    roles,
    tenantId: "t",
  });

  it.each([
    [["admin"], true],
    [["platform-admin"], true],
    [["operator"], false],
    [["viewer"], false],
    [["admin", "viewer"], true],
    [[], false],
  ] as const)("staff with roles %j → %s", async (roles, expected) => {
    expect.hasAssertions();
    expect(await access.authorize(principal(roles), "platform:read")).toBe(expected);
  });

  it("a customer principal is refused even with role admin", async () => {
    expect.hasAssertions();
    expect(await access.authorize(principal(["admin"], "customer"), "platform:read")).toBe(false);
  });
});
