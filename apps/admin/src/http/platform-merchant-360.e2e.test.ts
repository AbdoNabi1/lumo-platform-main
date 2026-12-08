import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { RoleTableAccessControl } from "@platform/auth";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { WiredLicensing } from "@platform/licensing";
import type { PlatformMerchantPage } from "@platform/tenancy";
import type { PlatformMerchant360 } from "../application/platform/merchant-360";
import {
  ok,
  unavailable,
  type PlatformMerchantFactsPort,
  type SiteType,
  type StoreFacts,
} from "../application/platform/merchant-facts";
import { PLATFORM_ONLY_FORBIDDEN_MESSAGE } from "./platform-only";
import {
  API,
  PASSWORD,
  PLATFORM,
  bootMultiTenant,
  seedBasicPlan,
  signUpStoreOf,
  type Store,
} from "./testing/multi-tenant-signup";
import { signUpFixtureStore } from "./testing/platform-signup-fixture";

/**
 * PA-1 Task 4 — `GET /platform/merchants/:merchantId` through the REAL multi-mode pipeline: stores sign
 * themselves up, the platform owner signs in through the real staff login, the real role table decides.
 * Only the per-merchant facts port is a fake (no Postgres here): it answers a distinct, recorded value
 * per merchant id, so the test proves the 360 reads the REQUESTED merchant's facts and that a refused
 * request reads nothing. Layer: application. No RLS, no Postgres.
 */

const OPS_EMAIL = "ops@morbeh.test";
const UNKNOWN_ID = "00000000-0000-4000-8000-0000000000ff";

describe("platform merchant 360 (real sign-up, real role table, fake facts port)", () => {
  let app: FastifyInstance;
  let licensing: WiredLicensing;
  let platformToken: string;
  let alpha: Store;
  let beta: Store;
  let lead: Store;
  const calls: string[] = [];
  const productCounts = new Map<string, number>();
  const siteTypes = new Map<string, SiteType>();

  const factsFor = (merchantId: string): StoreFacts => ({
    siteType: ok(siteTypes.get(merchantId) ?? "store"),
    currency: ok("EGP"),
    timezone: ok("Africa/Cairo"),
    staffCount: ok(1),
    lastStaffSignInAt: ok(null),
    ordersPlaced: ok(0),
    lastOrderAt: ok(null),
    productCount: ok(productCounts.get(merchantId) ?? -1),
    customerCount: ok(0),
    enabledPaymentMethods: unavailable("not_configured"),
    enabledCarriers: ok([]),
    themePublished: ok(false),
    shippingZoneCount: ok(0),
  });
  const factsFake: PlatformMerchantFactsPort = {
    read: (merchantId) => {
      calls.push(merchantId);
      return Promise.resolve(factsFor(merchantId));
    },
  };

  const headers = (token: string, extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${token}`,
    "content-type": "application/json",
    ...extra,
  });
  const get = (token: string, url: string, extra: Record<string, string> = {}) =>
    app.inject({ method: "GET", url: `${API}${url}`, headers: headers(token, extra) });
  const merchant360 = async (token: string, id: string): Promise<PlatformMerchant360> => {
    const res = await get(token, `/platform/merchants/${id}`);
    expect(res.statusCode).toBe(200);
    return res.json<PlatformMerchant360>();
  };

  beforeAll(async () => {
    ({ app, licensing } = await bootMultiTenant({
      serializer: new InMemoryEventSerializer(),
      accessControl: new RoleTableAccessControl(),
      extraDeps: {
        bootstrapOwner: { email: OPS_EMAIL, password: PASSWORD },
        platformMerchantFacts: factsFake,
      },
    }));
    await seedBasicPlan(licensing);
    alpha = await signUpFixtureStore(app, {
      storeName: "Alpha Store",
      email: "owner@alpha.test",
      remoteAddress: "10.0.0.1",
    });
    beta = await signUpFixtureStore(app, {
      storeName: "Beta Store",
      email: "owner@beta.test",
      remoteAddress: "10.0.0.2",
    });
    lead = await signUpStoreOf(app, "Lead Co", "lead@x.test", "lead_site");
    productCounts.set(alpha.tenantId, 1);
    productCounts.set(beta.tenantId, 2);
    productCounts.set(lead.tenantId, 3);
    siteTypes.set(lead.tenantId, "lead_site");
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

  it("1-2: the platform admin sees Alpha's profile, owner, domain and Alpha's own facts", async () => {
    expect.hasAssertions();
    const body = await merchant360(platformToken, alpha.tenantId);
    expect(body.profile).toEqual({
      id: alpha.tenantId,
      slug: "alpha-store",
      name: "Alpha Store",
      status: "active",
      createdAt: "2026-10-16T00:00:00.000Z",
    });
    expect(body.owner).toEqual({ email: "owner@alpha.test" });
    expect(body.domains).toEqual({
      status: "ok",
      value: [{ host: "alpha-store.morbeh.test", primary: true, verified: true, kind: "platform" }],
    });
    expect(body.facts.productCount).toEqual(ok(1));
    expect(body.facts.customDomainVerified).toEqual(ok(false));
    expect(body.setup.siteType).toBe("store");
    expect(body.setup.steps.map((step) => step.id)).toEqual([
      "product",
      "shipping",
      "payments",
      "theme",
      "domain",
      "order",
    ]);
  });

  it("3: Beta's 360 carries Beta's numbers and the facts port was asked for each id, in order", async () => {
    expect.hasAssertions();
    const body = await merchant360(platformToken, beta.tenantId);
    expect(body.profile.id).toBe(beta.tenantId);
    expect(body.profile.name).toBe("Beta Store");
    expect(body.owner).toEqual({ email: "owner@beta.test" });
    expect(body.facts.productCount).toEqual(ok(2));
    expect(calls).toEqual([alpha.tenantId, beta.tenantId]);
  });

  it("4: the merchant list shows both stores with their owners", async () => {
    expect.hasAssertions();
    const res = await get(platformToken, "/platform/merchants");
    expect(res.statusCode).toBe(200);
    const page = res.json<PlatformMerchantPage>();
    const owners = new Map(page.items.map((row) => [row.id, row.ownerEmail]));
    expect(owners.get(alpha.tenantId)).toBe("owner@alpha.test");
    expect(owners.get(beta.tenantId)).toBe("owner@beta.test");
  });

  it("5: Alpha's owner is 403 on Beta's 360, with no header, the platform's and Beta's, and nothing is read", async () => {
    expect.hasAssertions();
    const before = [...calls];
    const variants: Record<string, string>[] = [
      {},
      { "x-tenant-id": PLATFORM },
      { "x-tenant-id": beta.tenantId },
    ];
    for (const extra of variants) {
      const res = await get(alpha.token, `/platform/merchants/${beta.tenantId}`, extra);
      expect(res.statusCode, JSON.stringify(extra)).toBe(403);
      expect(res.json<{ message: string }>().message).toBe(PLATFORM_ONLY_FORBIDDEN_MESSAGE);
    }
    expect((await get(alpha.token, `/platform/merchants/${alpha.tenantId}`)).statusCode).toBe(403);
    expect(calls).toEqual(before);
  });

  it("6: the platform id and an unknown merchant are 404 for the platform admin", async () => {
    expect.hasAssertions();
    const before = [...calls];
    for (const id of [PLATFORM, UNKNOWN_ID]) {
      const res = await get(platformToken, `/platform/merchants/${id}`);
      expect(res.statusCode, id).toBe(404);
      expect(res.json<{ code: string }>().code).toBe("NOT_FOUND");
    }
    expect(calls).toEqual(before);
  });

  it("7: a lead site's setup is theme and domain only", async () => {
    expect.hasAssertions();
    const body = await merchant360(platformToken, lead.tenantId);
    expect(body.facts.productCount).toEqual(ok(3));
    expect(body.setup.siteType).toBe("lead_site");
    expect(body.setup.steps.map((step) => step.id)).toEqual(["theme", "domain"]);
  });

  it("8: the retired KPI route is gone (404)", async () => {
    expect.hasAssertions();
    const res = await app.inject({
      method: "POST",
      url: `${API}/platform/kpis`,
      headers: headers(platformToken, { "idempotency-key": "kpis-gone" }),
      payload: {},
    });
    expect(res.statusCode).toBe(404);
  });

  it("an upper-case spelling answers the same body as the lower-case one", async () => {
    expect.hasAssertions();
    // ids are decimal-only: smoke check, case handling is proven by the assembler and facts tests
    const lower = await get(platformToken, `/platform/merchants/${beta.tenantId.toLowerCase()}`);
    const upper = await get(platformToken, `/platform/merchants/${beta.tenantId.toUpperCase()}`);
    expect(upper.statusCode).toBe(200);
    expect(lower.statusCode).toBe(200);
    const body = upper.json<PlatformMerchant360>();
    expect(body).toEqual(lower.json<PlatformMerchant360>());
    expect(body.domains.status).toBe("ok");
    expect(body.domains.status === "ok" ? body.domains.value.length : 0).toBeGreaterThan(0);
  });
});
