import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runInTenantTransaction, type Database, type TransactionClient } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import { PrismaPlatformMerchantFactsQuery } from "./platform-merchant-facts-query";

/**
 * PA-1 Task 3: the per-merchant facts query against a real PostgreSQL. HONESTLY GATED on
 * `DATABASE_URL_TEST` (never point it at a hosted database); it runs in CI's db-integration job.
 *
 * Tenant B is the adversarial neighbour: every table the query reads holds rows for B with values
 * that would visibly change A's facts if an alias lost its `"tenant_id" = $1` predicate. Tenant C
 * has no rows at all; D and E probe the order counter (drafts only / corrupt).
 *
 * Merchant ids are UUID-shaped (the facts module refuses anything else) and end in a LETTER so the
 * upper-case spelling really differs from the stored one.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

const NOW = new Date("2026-12-07T10:00:00.000Z");
const at = (iso: string) => new Date(iso);

const ok = <T>(value: T) => ({ status: "ok", value });
const unavailable = (reason: string) => ({ status: "unavailable", reason });

describe.runIf(Boolean(databaseUrl))("PlatformMerchantFactsQuery (integration, PA-1 T3)", () => {
  const runPrefix = crypto.randomUUID().slice(0, 8);
  const tenantOf = (letter: string) => `${runPrefix}-0000-4000-8000-00000000000${letter}`;
  const A = tenantOf("a");
  const B = tenantOf("b");
  const C = tenantOf("c");
  const D = tenantOf("d");
  const E = tenantOf("e");
  const tenants = [A, B, C, D, E];

  let prisma: Database;
  let query: PrismaPlatformMerchantFactsQuery;
  const logger = { error: vi.fn() };

  let rowCounter = 0;
  const rowUuid = () =>
    `${runPrefix}-0000-7000-8000-${(++rowCounter).toString(16).padStart(12, "0")}`;

  interface StaffFixture {
    readonly email: string;
    readonly status?: string;
    readonly roles?: readonly { readonly key: string; readonly expiresAt?: string }[];
    readonly sessions?: readonly string[];
  }

  /** A staff principal: a principal + a `staff:` password credential + role assignments + sessions. */
  async function seedStaff(tx: TransactionClient, tenantId: string, staff: StaffFixture) {
    const id = rowUuid();
    const externalId = `staff-${id}`;
    await tx.securityPrincipal.create({
      data: {
        id,
        tenantId,
        externalId,
        kind: "human",
        displayName: staff.email,
        status: staff.status ?? "active",
      },
    });
    await tx.securityPasswordCredential.create({
      data: {
        id: rowUuid(),
        tenantId,
        identifier: `staff:${staff.email}`,
        principalExternalId: externalId,
        passwordHash: "scrypt$not-a-real-hash",
      },
    });
    for (const role of staff.roles ?? [{ key: "admin" }]) {
      await tx.securityRoleAssignment.create({
        data: {
          id: rowUuid(),
          tenantId,
          principalRef: id,
          roleKey: role.key,
          grantedBy: "integration-test",
          status: "active",
          expiresAt: role.expiresAt === undefined ? null : at(role.expiresAt),
          grantedAt: at("2026-01-01T00:00:00.000Z"),
        },
      });
    }
    for (const established of staff.sessions ?? []) {
      await seedSession(tx, tenantId, id, established);
    }
  }

  async function seedSession(
    tx: TransactionClient,
    tenantId: string,
    principalRef: string,
    established: string,
  ) {
    await tx.securitySession.create({
      data: {
        id: rowUuid(),
        tenantId,
        principalRef,
        status: "active",
        refreshFingerprint: "not-a-real-fingerprint",
        establishedAt: at(established),
        lastSeenAt: at(established),
        expiresAt: at("2031-01-01T00:00:00.000Z"),
      },
    });
  }

  async function seedProducts(
    tx: TransactionClient,
    tenantId: string,
    live: number,
    deleted: number,
  ) {
    const rows = Array.from({ length: live + deleted }, (_, index) => ({
      id: rowUuid(),
      tenantId,
      sku: `sku-${index}`,
      name: `Product ${index}`,
      slug: `product-${index}`,
      categoryRefs: [],
      mediaRefs: [],
      publishState: index % 2 === 0 ? "published" : "draft",
      deletedAt: index >= live ? at("2026-11-01T00:00:00.000Z") : null,
    }));
    await tx.product.createMany({ data: rows });
  }

  async function seedCustomers(
    tx: TransactionClient,
    tenantId: string,
    live: number,
    deleted: number,
  ) {
    const rows = Array.from({ length: live + deleted }, (_, index) => ({
      id: rowUuid(),
      tenantId,
      email: `customer-${index}@example.test`,
      name: `Customer ${index}`,
      isGuest: index % 2 === 1,
      deletedAt: index >= live ? at("2026-11-01T00:00:00.000Z") : null,
    }));
    await tx.customer.createMany({ data: rows });
  }

  async function seedOrder(
    tx: TransactionClient,
    tenantId: string,
    number: string,
    created: string,
  ) {
    await tx.order.create({
      data: {
        id: rowUuid(),
        tenantId,
        orderNumber: number,
        customerRef: "customer-ref",
        currency: "EGP",
        createdAt: at(created),
      },
    });
  }

  async function seedZones(tx: TransactionClient, tenantId: string, count: number) {
    await tx.shippingZone.createMany({
      data: Array.from({ length: count }, (_, index) => ({
        id: rowUuid(),
        tenantId,
        name: `Zone ${index}`,
      })),
    });
  }

  const inTenant = (tenantId: string, fn: (tx: TransactionClient) => Promise<void>) =>
    runInTenantTransaction(prisma, tenantId, fn, { timeoutMs: 120_000 });

  beforeAll(async () => {
    prisma = createTestPrismaClient(databaseUrl);
    query = new PrismaPlatformMerchantFactsQuery({
      prisma,
      clock: { now: () => NOW },
      logger,
    });

    // ---- tenant A: the merchant whose facts every assertion pins -----------------------------
    await inTenant(A, async (tx) => {
      await tx.storeSettings.create({
        data: { tenantId: A, currency: "EGP", timezone: "Africa/Cairo", siteType: "store" },
      });
      // Counted: two active staff (the first holds two roles: still ONE person).
      await seedStaff(tx, A, {
        email: "a-one@example.test",
        roles: [{ key: "admin" }, { key: "operator" }],
        sessions: ["2026-12-01T08:00:00.000Z", "2026-12-02T09:00:00.000Z"],
      });
      await seedStaff(tx, A, {
        email: "a-two@example.test",
        roles: [{ key: "operator", expiresAt: "2027-01-01T00:00:00.000Z" }],
        sessions: ["2026-11-20T08:00:00.000Z"],
      });
      // Not counted: a deactivated member and a role that expired yesterday.
      await seedStaff(tx, A, { email: "a-suspended@example.test", status: "suspended" });
      await seedStaff(tx, A, {
        email: "a-expired@example.test",
        roles: [{ key: "admin", expiresAt: "2026-12-06T10:00:00.000Z" }],
      });
      // A shopper principal (no `staff:` credential) with a NEWER session must not move the date.
      const shopper = rowUuid();
      await tx.securityPrincipal.create({
        data: {
          id: shopper,
          tenantId: A,
          externalId: `shopper-${shopper}`,
          kind: "human",
          displayName: "shopper",
          status: "active",
        },
      });
      await seedSession(tx, A, shopper, "2026-12-04T12:00:00.000Z");

      await tx.orderNumberCounter.create({ data: { tenantId: A, lastNumber: 1003 } });
      await seedOrder(tx, A, "1001", "2026-12-01T10:00:00.000Z");
      await seedOrder(tx, A, "1002", "2026-12-02T10:00:00.000Z");
      await seedOrder(tx, A, "1003", "2026-12-03T10:00:00.000Z");

      await seedProducts(tx, A, 3, 1);
      await seedCustomers(tx, A, 4, 1);
      await tx.merchantPaymentSettings.create({
        data: { tenantId: A, enabledMethods: ["cod"] },
      });
      await tx.merchantCarrierSettings.create({
        data: { tenantId: A, enabledCarriers: ["bosta"] },
      });
      await tx.onlineStoreTheme.create({
        data: { tenantId: A, draft: {}, published: { theme: "base" } },
      });
      await seedZones(tx, A, 2);
    });

    // ---- tenant B: adversarial — more, newer, different in every table -----------------------
    await inTenant(B, async (tx) => {
      await tx.storeSettings.create({
        data: { tenantId: B, currency: "USD", timezone: "UTC", siteType: "lead_site" },
      });
      for (let index = 0; index < 5; index += 1) {
        await seedStaff(tx, B, {
          email: `b-${index}@example.test`,
          sessions: ["2030-01-01T00:00:00.000Z"],
        });
      }
      await tx.orderNumberCounter.create({ data: { tenantId: B, lastNumber: 9000 } });
      // "1003" is A's counter value: it would be A's newest order if `o."tenant_id"` were missing.
      await seedOrder(tx, B, "1003", "2030-01-01T00:00:00.000Z");
      await seedOrder(tx, B, "9000", "2030-02-01T00:00:00.000Z");

      await seedProducts(tx, B, 50, 0);
      await seedCustomers(tx, B, 50, 0);
      await tx.merchantPaymentSettings.create({
        data: { tenantId: B, enabledMethods: ["cod", "paymob_card", "fawry"] },
      });
      await tx.merchantCarrierSettings.create({
        data: { tenantId: B, enabledCarriers: ["bosta", "aramex"] },
      });
      await tx.onlineStoreTheme.create({ data: { tenantId: B, draft: {} } });
      await seedZones(tx, B, 9);
    });

    // ---- tenant D: drafts only (counter at FIRST_ORDER_NUMBER - 1); tenant E: corrupt counter --
    await inTenant(D, async (tx) => {
      await tx.orderNumberCounter.create({ data: { tenantId: D, lastNumber: 1000 } });
    });
    await inTenant(E, async (tx) => {
      await tx.orderNumberCounter.create({ data: { tenantId: E, lastNumber: 5 } });
    });
  }, 180_000);

  afterAll(async () => {
    for (const tenantId of tenants) {
      await inTenant(tenantId, async (tx) => {
        await tx.securitySession.deleteMany({ where: { tenantId } });
        await tx.securityRoleAssignment.deleteMany({ where: { tenantId } });
        await tx.securityPasswordCredential.deleteMany({ where: { tenantId } });
        await tx.securityPrincipal.deleteMany({ where: { tenantId } });
        await tx.order.deleteMany({ where: { tenantId } });
        await tx.orderNumberCounter.deleteMany({ where: { tenantId } });
        await tx.product.deleteMany({ where: { tenantId } });
        await tx.customer.deleteMany({ where: { tenantId } });
        await tx.merchantPaymentSettings.deleteMany({ where: { tenantId } });
        await tx.merchantCarrierSettings.deleteMany({ where: { tenantId } });
        await tx.onlineStoreTheme.deleteMany({ where: { tenantId } });
        await tx.shippingZone.deleteMany({ where: { tenantId } });
        await tx.storeSettings.deleteMany({ where: { tenantId } });
      });
    }
    await prisma.$disconnect();
  }, 180_000);

  const FACTS_OF_A = {
    siteType: ok("store"),
    currency: ok("EGP"),
    timezone: ok("Africa/Cairo"),
    staffCount: ok(2),
    lastStaffSignInAt: ok("2026-12-02T09:00:00.000Z"),
    ordersPlaced: ok(3),
    lastOrderAt: ok("2026-12-03T10:00:00.000Z"),
    productCount: ok(3),
    customerCount: ok(4),
    enabledPaymentMethods: ok(["cod"]),
    enabledCarriers: ok(["bosta"]),
    themePublished: ok(true),
    shippingZoneCount: ok(2),
  };

  it("A: reads exactly A's facts, whatever the adversarial tenant B holds", async () => {
    expect.hasAssertions();
    expect(await query.read(A)).toEqual(FACTS_OF_A);
  });

  it("B: reads exactly B's own facts", async () => {
    expect.hasAssertions();
    expect(await query.read(B)).toEqual({
      siteType: ok("lead_site"),
      currency: ok("USD"),
      timezone: ok("UTC"),
      staffCount: ok(5),
      lastStaffSignInAt: ok("2030-01-01T00:00:00.000Z"),
      ordersPlaced: ok(8000),
      lastOrderAt: ok("2030-02-01T00:00:00.000Z"),
      productCount: ok(50),
      customerCount: ok(50),
      enabledPaymentMethods: ok(["cod", "paymob_card", "fawry"]),
      enabledCarriers: ok(["bosta", "aramex"]),
      themePublished: ok(false),
      shippingZoneCount: ok(9),
    });
  });

  it("C: a merchant with no rows at all is unavailable or empty, never invented", async () => {
    expect.hasAssertions();
    expect(await query.read(C)).toEqual({
      siteType: unavailable("not_configured"),
      currency: unavailable("not_configured"),
      timezone: unavailable("not_configured"),
      staffCount: ok(0),
      lastStaffSignInAt: ok(null),
      ordersPlaced: ok(0),
      lastOrderAt: ok(null),
      productCount: ok(0),
      customerCount: ok(0),
      enabledPaymentMethods: unavailable("not_configured"),
      enabledCarriers: ok([]),
      themePublished: ok(false),
      shippingZoneCount: ok(0),
    });
  });

  it("A in upper case: the same populated facts as the stored spelling, not zeros", async () => {
    expect.hasAssertions();
    expect(A.toUpperCase()).not.toBe(A);
    const upper = await query.read(A.toUpperCase());
    expect(upper).toEqual(await query.read(A));
    expect(upper).toEqual(FACTS_OF_A);
    expect(upper.productCount).toEqual(ok(3));
    expect(upper.staffCount).toEqual(ok(2));
  });

  it("D: a shop that only drafted orders has 0 orders placed and no last order", async () => {
    expect.hasAssertions();
    const facts = await query.read(D);
    expect(facts.ordersPlaced).toEqual(ok(0));
    expect(facts.lastOrderAt).toEqual(ok(null));
  });

  it("E: a corrupt order counter is unavailable and logged, never zero", async () => {
    expect.hasAssertions();
    logger.error.mockClear();
    const facts = await query.read(E);
    expect(facts.ordersPlaced).toEqual(unavailable("read_failed"));
    expect(facts.lastOrderAt).toEqual(unavailable("read_failed"));
    expect(logger.error).toHaveBeenCalledWith("platform merchant facts inconsistent", {
      merchantId: E,
      fact: "ordersPlaced",
      error: "order counter out of range",
    });
  });
});
