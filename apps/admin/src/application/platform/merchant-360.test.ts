import { describe, expect, it, vi } from "vitest";
import type { PlatformMerchantRow, ShopDomainView } from "@platform/tenancy";
import { assemblePlatformMerchant360, type PlatformMerchant360Ports } from "./merchant-360";
import {
  FACT_KEYS,
  ok,
  unavailable,
  type Fact,
  type StoreFacts,
  type MerchantFacts,
} from "./merchant-facts";
import { computeSetupProgress } from "./setup-progress";

const ID = "00000000-0000-4000-8000-000000000001";
const ID_B_LOWER = "00000000-0000-4000-8000-00000000000b";
const ID_B_UPPER = "00000000-0000-4000-8000-00000000000B";

const row = (over: Partial<PlatformMerchantRow> = {}): PlatformMerchantRow => ({
  id: ID,
  slug: "alpha-store",
  name: "Alpha Store",
  status: "active",
  createdAt: "2026-10-16T00:00:00.000Z",
  ownerEmail: "o@x.test",
  ...over,
});

const domain = (over: Partial<ShopDomainView> = {}): ShopDomainView => ({
  id: "d1",
  shopId: ID,
  hostname: "alpha-store.morbeh.test",
  kind: "platform",
  status: "verified",
  isPrimary: true,
  verifiedAt: "2026-10-16T00:00:00.000Z",
  ...over,
});

const storeFacts = (over: Partial<StoreFacts> = {}): StoreFacts => ({
  siteType: ok("store"),
  currency: ok("EGP"),
  timezone: ok("Africa/Cairo"),
  staffCount: ok(1),
  lastStaffSignInAt: ok(null),
  ordersPlaced: ok(2),
  lastOrderAt: ok("2026-10-17T00:00:00.000Z"),
  productCount: ok(3),
  customerCount: ok(4),
  enabledPaymentMethods: ok(["cod"]),
  enabledCarriers: ok([]),
  themePublished: ok(false),
  shippingZoneCount: ok(1),
  ...over,
});

interface Fakes {
  readonly ports: PlatformMerchant360Ports;
  readonly findMerchant: ReturnType<typeof vi.fn>;
  readonly listDomains: ReturnType<typeof vi.fn>;
  readonly readStoreFacts: ReturnType<typeof vi.fn>;
  readonly error: ReturnType<typeof vi.fn>;
}

function fakes(
  over: {
    readonly row?: PlatformMerchantRow | null;
    readonly domains?: readonly ShopDomainView[];
    readonly facts?: StoreFacts;
  } = {},
): Fakes {
  const findMerchant = vi.fn(() => Promise.resolve(over.row === undefined ? row() : over.row));
  const listDomains = vi.fn(() => Promise.resolve(over.domains ?? [domain()]));
  const readStoreFacts = vi.fn(() => Promise.resolve(over.facts ?? storeFacts()));
  const error = vi.fn();
  return {
    ports: { findMerchant, listDomains, readStoreFacts, logger: { error } },
    findMerchant,
    listDomains,
    readStoreFacts,
    error,
  };
}

async function value(f: Fakes, merchantId = ID) {
  const result = await assemblePlatformMerchant360(f.ports, merchantId);
  if (result.kind !== "ok") throw new Error("expected an ok result");
  return result.value;
}

describe("assemblePlatformMerchant360", () => {
  it("A1: assembles profile, owner, domains, 14 facts and the setup progress", async () => {
    expect.hasAssertions();
    const f = fakes();
    const v = await value(f);
    expect(Object.keys(v.profile).sort()).toEqual(["createdAt", "id", "name", "slug", "status"]);
    expect(v.profile).toEqual({
      id: ID,
      slug: "alpha-store",
      name: "Alpha Store",
      status: "active",
      createdAt: "2026-10-16T00:00:00.000Z",
    });
    expect(v.owner).toEqual({ email: "o@x.test" });
    expect(Object.keys(v.facts).sort()).toEqual([...FACT_KEYS, "customDomainVerified"].sort());
    expect(v.setup).toEqual(computeSetupProgress(v.facts));
    expect(v.domains).toEqual({
      status: "ok",
      value: [{ host: "alpha-store.morbeh.test", primary: true, verified: true, kind: "platform" }],
    });
    expect(f.error).not.toHaveBeenCalled();
  });

  it("A2: an unknown merchant is not_found and nothing else is read", async () => {
    expect.hasAssertions();
    const f = fakes({ row: null });
    expect(await assemblePlatformMerchant360(f.ports, ID)).toEqual({ kind: "not_found" });
    expect(f.listDomains).not.toHaveBeenCalled();
    expect(f.readStoreFacts).not.toHaveBeenCalled();
  });

  it("A3: a rejecting findMerchant is not swallowed and nothing else is read", async () => {
    expect.hasAssertions();
    const f = fakes();
    f.findMerchant.mockRejectedValueOnce(new Error("db down"));
    await expect(assemblePlatformMerchant360(f.ports, ID)).rejects.toThrow("db down");
    expect(f.listDomains).not.toHaveBeenCalled();
    expect(f.readStoreFacts).not.toHaveBeenCalled();
  });

  it("A4: a merchant without an owner has owner null and the rest unchanged", async () => {
    expect.hasAssertions();
    const v = await value(fakes({ row: row({ ownerEmail: null }) }));
    expect(v.owner).toBeNull();
    expect(v.profile.name).toBe("Alpha Store");
    expect(v.facts.productCount).toEqual(ok(3));
  });

  it("A5: a failing domain read leaves the rest intact and the domain step unknown", async () => {
    expect.hasAssertions();
    const f = fakes();
    f.listDomains.mockRejectedValueOnce(new Error("domains down"));
    const v = await value(f);
    expect(v.domains).toEqual(unavailable("read_failed"));
    expect(v.facts.customDomainVerified).toEqual(unavailable("read_failed"));
    expect(v.setup.steps.find((step) => step.id === "domain")).toEqual({
      id: "domain",
      state: "unknown",
      reason: "read_failed",
    });
    expect(v.profile.id).toBe(ID);
    expect(v.owner).toEqual({ email: "o@x.test" });
    expect(v.facts.productCount).toEqual(ok(3));
    expect(f.error).toHaveBeenCalledTimes(1);
    expect(f.error).toHaveBeenCalledWith("platform merchant 360 read failed", {
      merchantId: ID,
      part: "domains",
      error: "domains down",
    });
  });

  it("A6: a failing facts read makes every store fact unavailable and keeps the profile ok", async () => {
    expect.hasAssertions();
    const f = fakes({
      domains: [
        domain(),
        domain({ id: "d2", hostname: "shop.example.test", kind: "custom", isPrimary: false }),
      ],
    });
    f.readStoreFacts.mockRejectedValueOnce(new Error("facts down"));
    const v = await value(f);
    for (const key of FACT_KEYS) expect(v.facts[key]).toEqual(unavailable("read_failed"));
    expect(v.facts.customDomainVerified).toEqual(ok(true));
    expect(v.setup.siteType).toBeNull();
    expect(v.setup.steps).toEqual([]);
    expect(v.profile.name).toBe("Alpha Store");
    expect(f.error).toHaveBeenCalledTimes(1);
    expect(f.error).toHaveBeenCalledWith("platform merchant 360 read failed", {
      merchantId: ID,
      part: "facts",
      error: "facts down",
    });
  });

  it("A7: store facts with unavailable entries pass through by identity", async () => {
    expect.hasAssertions();
    const mixed = storeFacts({
      enabledPaymentMethods: unavailable("not_configured"),
      lastOrderAt: unavailable("read_failed"),
    });
    const v = await value(fakes({ facts: mixed }));
    for (const key of FACT_KEYS) expect(v.facts[key]).toBe(mixed[key]);
  });

  it("A8: only a verified custom domain makes customDomainVerified true", async () => {
    expect.hasAssertions();
    const platform = domain();
    const pending = domain({
      id: "d2",
      hostname: "a.example.test",
      kind: "custom",
      status: "pending",
      isPrimary: false,
      verifiedAt: null,
    });
    const verified = domain({
      id: "d3",
      hostname: "b.example.test",
      kind: "custom",
      isPrimary: false,
    });
    const flag = async (domains: readonly ShopDomainView[]): Promise<Fact<boolean>> =>
      (await value(fakes({ domains }))).facts.customDomainVerified;
    expect(await flag([platform, pending, verified])).toEqual(ok(true));
    expect(await flag([platform, pending])).toEqual(ok(false));
    expect(await flag([platform])).toEqual(ok(false));
  });

  it("A9: domains are sorted primary first then host ascending and mapped to four fields", async () => {
    expect.hasAssertions();
    const v = await value(
      fakes({
        domains: [
          domain({ id: "d1", hostname: "z.example.test", kind: "custom", isPrimary: false }),
          domain({ id: "d2", hostname: "b.example.test", kind: "custom", isPrimary: false }),
          domain({ id: "d3", hostname: "p.morbeh.test", isPrimary: true }),
        ],
      }),
    );
    expect(v.domains).toEqual({
      status: "ok",
      value: [
        { host: "p.morbeh.test", primary: true, verified: true, kind: "platform" },
        { host: "b.example.test", primary: false, verified: true, kind: "custom" },
        { host: "z.example.test", primary: false, verified: true, kind: "custom" },
      ],
    });
  });

  it("A10: the serialised result carries no owner email key, password or other staff email", async () => {
    expect.hasAssertions();
    const text = JSON.stringify(await value(fakes()));
    expect(text).not.toContain("ownerEmail");
    expect(text.toLowerCase()).not.toContain("password");
    expect(text.match(/[\w.+-]+@[\w-]+\.[\w.]+/g)).toEqual(["o@x.test"]);
  });

  it("A11: the stored id, not the request spelling, drives every later read and the DTO", async () => {
    expect.hasAssertions();
    expect(ID_B_UPPER).not.toBe(ID_B_LOWER);
    const f = fakes({ row: row({ id: ID_B_LOWER }) });
    const v = await value(f, ID_B_UPPER);
    expect(f.findMerchant).toHaveBeenCalledTimes(1);
    expect(f.findMerchant).toHaveBeenCalledWith(ID_B_UPPER);
    expect(f.listDomains).toHaveBeenCalledTimes(1);
    expect(f.listDomains).toHaveBeenCalledWith(ID_B_LOWER);
    expect(f.readStoreFacts).toHaveBeenCalledTimes(1);
    expect(f.readStoreFacts).toHaveBeenCalledWith(ID_B_LOWER);
    expect(v.profile.id).toBe(ID_B_LOWER);
  });

  it("A12: a failing read is logged with the stored id", async () => {
    expect.hasAssertions();
    const f = fakes({ row: row({ id: ID_B_LOWER }) });
    f.listDomains.mockRejectedValueOnce(new Error("x"));
    await value(f, ID_B_UPPER);
    expect(f.error).toHaveBeenCalledWith(
      "platform merchant 360 read failed",
      expect.objectContaining({ merchantId: ID_B_LOWER }),
    );
  });

  it("the facts type is the contract's: MerchantFacts has the 14 keys", () => {
    expect.hasAssertions();
    const keys: readonly (keyof MerchantFacts)[] = [...FACT_KEYS, "customDomainVerified"];
    expect(keys).toHaveLength(14);
  });
});
