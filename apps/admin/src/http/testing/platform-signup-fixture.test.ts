import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { RoleTableAccessControl } from "@platform/auth";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { API, PASSWORD, PLATFORM, bootMultiTenant, seedBasicPlan } from "./multi-tenant-signup";
import { signUpFixtureStore } from "./platform-signup-fixture";

/**
 * Proves the real sign-up limiter is in force and keyed by remote address, so the platform route tests can
 * build populations with distinct addresses without touching production throttling. The three cases share
 * ONE boot and run in order: each builds on the sign-ups of the one before.
 */
describe("signUpFixtureStore (real sign-up limiter, keyed by address)", () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    const booted = await bootMultiTenant({
      serializer: new InMemoryEventSerializer(),
      accessControl: new RoleTableAccessControl(),
    });
    app = booted.app;
    await seedBasicPlan(booted.licensing);
  });
  afterAll(async () => {
    await app.close();
  });

  it("signs six stores up from six addresses and returns the owner's Store each time", async () => {
    expect.hasAssertions();
    const stores = [];
    for (let n = 1; n <= 6; n += 1) {
      stores.push(
        await signUpFixtureStore(app, {
          storeName: `Fixture Shop ${String(n)}`,
          email: `owner${String(n)}@shop.test`,
          remoteAddress: `10.0.0.${String(n)}`,
        }),
      );
    }
    expect(new Set(stores.map((store) => store.tenantId)).size).toBe(6);
    for (const [index, store] of stores.entries()) {
      expect(store.email).toBe(`owner${String(index + 1)}@shop.test`);
      expect(store.token.length).toBeGreaterThan(20);
      expect(store.storeUrl).toBe(`https://fixture-shop-${String(index + 1)}.morbeh.test`);
    }
  });

  it("accepts four more from 10.0.0.1 (that address is then at five attempts)", async () => {
    expect.hasAssertions();
    for (let n = 7; n <= 10; n += 1) {
      const store = await signUpFixtureStore(app, {
        storeName: `Fixture Shop ${String(n)}`,
        email: `owner${String(n)}@shop.test`,
        remoteAddress: "10.0.0.1",
      });
      expect(store.email).toBe(`owner${String(n)}@shop.test`);
    }
  });

  it("refuses the sixth attempt from 10.0.0.1 with 429 (direct request, not the 201-only helper)", async () => {
    expect.hasAssertions();
    const res = await app.inject({
      method: "POST",
      url: `${API}/public/merchant-signup`,
      headers: { "content-type": "application/json", "x-tenant-id": PLATFORM },
      payload: {
        storeName: "Fixture Shop 11",
        email: "owner11@shop.test",
        password: PASSWORD,
        country: "EG",
        siteType: "store",
      },
      remoteAddress: "10.0.0.1",
    });
    expect(res.statusCode).toBe(429);
  });
});
