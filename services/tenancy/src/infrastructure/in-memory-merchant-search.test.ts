import { beforeEach, describe, expect, it } from "vitest";
import { isoAt, merchantHarness, merchantId } from "../testing/merchant-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

describe("InMemoryTenantRepository.search", () => {
  it("orders newest first and totals every match (U1)", async () => {
    const h = merchantHarness();
    await h.addMerchant({ n: 1, name: "One", createdAt: isoAt(1) });
    await h.addMerchant({ n: 2, name: "Two", createdAt: isoAt(2) });
    await h.addMerchant({ n: 3, name: "Three", createdAt: isoAt(3) });
    const result = await h.tenants.search({ limit: 10 });
    expect(result.items.map((r) => r.tenant.id.toString())).toEqual([
      merchantId(3),
      merchantId(2),
      merchantId(1),
    ]);
    expect(result.total).toBe(3);
    expect(result.hasNextPage).toBe(false);
    expect(result.items[0]?.createdAt).toEqual(isoAt(3));
  });

  it("breaks createdAt ties by id descending, stable across pages (U2)", async () => {
    const h = merchantHarness();
    await h.addMerchant({ n: 1, name: "One", createdAt: isoAt(5) });
    await h.addMerchant({ n: 2, name: "Two", createdAt: isoAt(5) });
    await h.addMerchant({ n: 3, name: "Three", createdAt: isoAt(5) });
    const first = await h.tenants.search({ limit: 2 });
    expect(first.items.map((r) => r.tenant.id.toString())).toEqual([merchantId(3), merchantId(2)]);
    const last = first.items[1];
    if (last === undefined) throw new Error("fixture");
    const second = await h.tenants.search({
      limit: 2,
      after: { createdAt: last.createdAt, id: last.tenant.id.toString() },
    });
    expect(second.items.map((r) => r.tenant.id.toString())).toEqual([merchantId(1)]);
    expect(second.hasNextPage).toBe(false);
  });

  it("walks pages with a cursor without a skip or a duplicate (U3)", async () => {
    const h = merchantHarness();
    for (const n of [1, 2, 3]) {
      await h.addMerchant({ n, name: `Shop ${n}`, createdAt: isoAt(n) });
    }
    const seen: string[] = [];
    let after: { createdAt: Date; id: string } | undefined;
    const flags: boolean[] = [];
    for (let page = 0; page < 3; page += 1) {
      const result = await h.tenants.search({
        limit: 1,
        ...(after === undefined ? {} : { after }),
      });
      flags.push(result.hasNextPage);
      expect(result.total).toBe(3);
      const item = result.items[0];
      if (item === undefined) throw new Error("fixture");
      seen.push(item.tenant.id.toString());
      after = { createdAt: item.createdAt, id: item.tenant.id.toString() };
    }
    expect(seen).toEqual([merchantId(3), merchantId(2), merchantId(1)]);
    expect(flags).toEqual([true, true, false]);
  });

  it("matches name or slug case-insensitively, and NFC against NFD (U6)", async () => {
    const h = merchantHarness();
    await h.addMerchant({ n: 1, name: "Alpha Store", slug: "alpha-store", createdAt: isoAt(1) });
    await h.addMerchant({ n: 2, name: "Café Beta", slug: "beta-shop", createdAt: isoAt(2) });
    await h.addMerchant({ n: 3, name: "متجر الأمل", slug: "amal", createdAt: isoAt(3) });
    const ids = async (text: string) =>
      (await h.tenants.search({ text, limit: 10 })).items.map((r) => r.tenant.id.toString());
    expect(await ids("ALPHA")).toEqual([merchantId(1)]);
    expect(await ids("alpha-store")).toEqual([merchantId(1)]);
    expect(await ids("BETA-SHOP")).toEqual([merchantId(2)]);
    expect(await ids("caf\u00e9")).toEqual([merchantId(2)]);
    expect(await ids("CAFE\u0301")).toEqual([merchantId(2)]);
    expect(await ids("cafe")).toEqual([]);
    expect(await ids("الأمل")).toEqual([merchantId(3)]);
    expect(await ids("متجر")).toEqual([merchantId(3)]);
  });

  it("treats a literal percent sign as text, never a wildcard", async () => {
    const h = merchantHarness();
    await h.addMerchant({ n: 1, name: "50% off", slug: "fifty-pct", createdAt: isoAt(1) });
    await h.addMerchant({ n: 2, name: "50 off", slug: "fifty", createdAt: isoAt(2) });
    const result = await h.tenants.search({ text: "50%", limit: 10 });
    expect(result.items.map((r) => r.tenant.name)).toEqual(["50% off"]);
  });

  it("intersects status, ids and text (U7) and an empty ids list matches nothing", async () => {
    const h = merchantHarness();
    await h.addMerchant({ n: 1, name: "Alpha One", createdAt: isoAt(1) });
    await h.addMerchant({ n: 2, name: "Alpha Two", status: "suspended", createdAt: isoAt(2) });
    await h.addMerchant({ n: 3, name: "Beta", status: "suspended", createdAt: isoAt(3) });
    const both = await h.tenants.search({
      text: "alpha",
      status: "suspended",
      ids: [merchantId(2), merchantId(3)],
      limit: 10,
    });
    expect(both.items.map((r) => r.tenant.id.toString())).toEqual([merchantId(2)]);
    expect(both.total).toBe(1);
    const none = await h.tenants.search({ ids: [], limit: 10 });
    expect(none).toEqual({ items: [], hasNextPage: false, total: 0 });
  });

  it("findRecord returns the row with createdAt, countByStatus zero-fills", async () => {
    const h = merchantHarness();
    expect(await h.tenants.countByStatus()).toEqual({ active: 0, suspended: 0, cancelled: 0 });
    await h.addMerchant({ n: 1, name: "One", createdAt: isoAt(1) });
    await h.addMerchant({ n: 2, name: "Two", status: "cancelled", createdAt: isoAt(2) });
    expect(await h.tenants.countByStatus()).toEqual({ active: 1, suspended: 0, cancelled: 1 });
    const record = await h.tenants.findRecord(merchantId(2));
    expect(record?.createdAt).toEqual(isoAt(2));
    expect(record?.tenant.name).toBe("Two");
    expect(await h.tenants.findRecord(merchantId(9))).toBeNull();
  });

  it("keeps the first createdAt when a tenant is saved again", async () => {
    const h = merchantHarness();
    await h.addMerchant({ n: 1, name: "One", createdAt: isoAt(1) });
    await h.addMerchant({ n: 1, name: "One renamed", createdAt: isoAt(9) });
    const record = await h.tenants.findRecord(merchantId(1));
    expect(record?.createdAt).toEqual(isoAt(1));
    expect(record?.tenant.name).toBe("One renamed");
  });
});

describe("InMemoryStaffDirectoryRepository.ownerEmailsOf", () => {
  it("returns the earliest row per shop, not the later teammate (U9)", async () => {
    const h = merchantHarness();
    await h.addStaff({ email: "owner@x.test", shopN: 1, createdAt: isoAt(1) });
    await h.addStaff({ email: "mate@x.test", shopN: 1, createdAt: isoAt(2) });
    const owners = await h.staffDirectory.ownerEmailsOf([merchantId(1), merchantId(2)]);
    expect(Object.fromEntries(owners)).toEqual({ [merchantId(1)]: "owner@x.test" });
    expect(owners.has(merchantId(2))).toBe(false);
  });

  it("picks the smaller email when createdAt is equal, whatever the insertion order", async () => {
    const h = merchantHarness();
    await h.addStaff({ email: "b@x.test", shopN: 1, createdAt: isoAt(1) });
    await h.addStaff({ email: "a@x.test", shopN: 1, createdAt: isoAt(1) });
    const owners = await h.staffDirectory.ownerEmailsOf([merchantId(1)]);
    expect(owners.get(merchantId(1))).toBe("a@x.test");
  });

  it("picks the earlier createdAt whatever its email or insertion order", async () => {
    const h = merchantHarness();
    await h.addStaff({ email: "a@x.test", shopN: 1, createdAt: isoAt(2) });
    await h.addStaff({ email: "z@x.test", shopN: 1, createdAt: isoAt(1) });
    const owners = await h.staffDirectory.ownerEmailsOf([merchantId(1)]);
    expect(owners.get(merchantId(1))).toBe("z@x.test");
  });

  it("returns an empty map for no shops", async () => {
    const h = merchantHarness();
    await h.addStaff({ email: "a@x.test", shopN: 1, createdAt: isoAt(1) });
    expect((await h.staffDirectory.ownerEmailsOf([])).size).toBe(0);
  });
});
