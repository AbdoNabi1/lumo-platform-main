import { beforeEach, describe, expect, it, vi } from "vitest";
import { isoAt, merchantHarness, merchantId } from "../testing/merchant-fixtures";
import { encodeMerchantCursor } from "./merchant-cursor";
import { SearchMerchants } from "./search-merchants.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

async function seeded() {
  const h = merchantHarness();
  await h.addMerchant({ n: 1, name: "Alpha Store", slug: "alpha-store", createdAt: isoAt(1) });
  await h.addMerchant({ n: 2, name: "Beta Shop", slug: "beta-shop", createdAt: isoAt(2) });
  await h.addMerchant({
    n: 3,
    name: "متجر الأمل",
    slug: "amal",
    status: "suspended",
    createdAt: isoAt(3),
  });
  await h.addStaff({ email: "owner@alpha.test", shopN: 1, createdAt: isoAt(1) });
  await h.addStaff({ email: "mate@alpha.test", shopN: 1, createdAt: isoAt(4) });
  await h.addStaff({ email: "owner@beta.test", shopN: 2, createdAt: isoAt(2) });
  const search = new SearchMerchants({ tenants: h.tenants, staffDirectory: h.staffDirectory });
  return { h, search };
}

async function run(search: SearchMerchants, input: Parameters<SearchMerchants["execute"]>[0]) {
  const result = await search.execute(input);
  if (!result.ok) throw new Error(`unexpected error: ${result.error.message}`);
  return result.value;
}

describe("SearchMerchants", () => {
  it("lists newest first with the full row shape and the owner email", async () => {
    const { search } = await seeded();
    const page = await run(search, {});
    expect(page.items.map((row) => row.id)).toEqual([merchantId(3), merchantId(2), merchantId(1)]);
    expect(page.total).toBe(3);
    expect(page.pageInfo).toEqual({ hasNextPage: false, endCursor: expect.any(String) });
    expect(page.items[2]).toEqual({
      id: merchantId(1),
      slug: "alpha-store",
      name: "Alpha Store",
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      ownerEmail: "owner@alpha.test",
    });
    expect(page.items[0]?.ownerEmail).toBeNull();
  });

  it("pages with an opaque cursor and keeps the same total (round trip)", async () => {
    const { search } = await seeded();
    const first = await run(search, { limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.pageInfo.hasNextPage).toBe(true);
    expect(first.total).toBe(3);
    const after = first.pageInfo.endCursor;
    if (after === null) throw new Error("fixture");
    const second = await run(search, { limit: 2, after });
    expect(second.items.map((row) => row.id)).toEqual([merchantId(1)]);
    expect(second.pageInfo.hasNextPage).toBe(false);
    expect(second.total).toBe(3);
    const ids = [...first.items, ...second.items].map((row) => row.id);
    expect(new Set(ids).size).toBe(3);
  });

  it("matches name or slug text case-insensitively, including Arabic", async () => {
    const { search } = await seeded();
    expect((await run(search, { q: "ALPHA" })).items.map((r) => r.id)).toEqual([merchantId(1)]);
    expect((await run(search, { q: "beta-shop" })).items.map((r) => r.id)).toEqual([merchantId(2)]);
    expect((await run(search, { q: "الأمل" })).items.map((r) => r.id)).toEqual([merchantId(3)]);
  });

  it("filters by status and combines it with text", async () => {
    const { search } = await seeded();
    expect((await run(search, { status: "suspended" })).total).toBe(1);
    expect((await run(search, { status: "active" })).total).toBe(2);
    expect((await run(search, { status: "suspended", q: "alpha" })).items).toEqual([]);
  });

  it("finds a shop by its OWNER email only, case- and space-insensitively (U8)", async () => {
    const { search } = await seeded();
    const owner = await run(search, { q: "owner@alpha.test" });
    expect(owner.items.map((r) => r.id)).toEqual([merchantId(1)]);
    expect(owner.total).toBe(1);
    const messy = await run(search, { q: "  Owner@Alpha.Test " });
    expect(messy.items.map((r) => r.id)).toEqual([merchantId(1)]);
    const upper = await run(search, { q: "OWNER@BETA.TEST" });
    expect(upper.items.map((r) => r.id)).toEqual([merchantId(2)]);
  });

  it("returns an empty page for a teammate email and for an unknown email (U8)", async () => {
    const { search } = await seeded();
    const empty = { items: [], pageInfo: { hasNextPage: false, endCursor: null }, total: 0 };
    expect(await run(search, { q: "mate@alpha.test" })).toEqual(empty);
    expect(await run(search, { q: "missing@nowhere.test" })).toEqual(empty);
  });

  it("applies the status filter on the email path", async () => {
    const { search } = await seeded();
    const page = await run(search, { q: "owner@alpha.test", status: "suspended" });
    expect(page.items).toEqual([]);
    expect(page.total).toBe(0);
  });

  it("treats a non-uuid shop id of a directory row as no match (never reaches Prisma)", async () => {
    const h = merchantHarness();
    await h.addStaff({ email: "odd@x.test", shopId: "not-a-uuid", createdAt: isoAt(1) });
    const searchSpy = vi.spyOn(h.tenants, "search").mockImplementation(() => {
      throw new Error("tenants.search must not be reached for a malformed shop id");
    });
    const ownersSpy = vi.spyOn(h.staffDirectory, "ownerEmailsOf");
    const search = new SearchMerchants({ tenants: h.tenants, staffDirectory: h.staffDirectory });

    const page = await run(search, { q: "odd@x.test" });

    expect(searchSpy).not.toHaveBeenCalled();
    expect(ownersSpy).not.toHaveBeenCalled();
    expect(page).toEqual({
      items: [],
      pageInfo: { hasNextPage: false, endCursor: null },
      total: 0,
    });
  });

  it("returns an empty page with a null cursor when nothing matches", async () => {
    const { search } = await seeded();
    const page = await run(search, { q: "zzz" });
    expect(page).toEqual({
      items: [],
      pageInfo: { hasNextPage: false, endCursor: null },
      total: 0,
    });
  });

  it.each([0, 101, 1.5, Number.NaN, -1])(
    "rejects limit %s with a VALIDATION error",
    async (limit) => {
      const { search } = await seeded();
      const result = await search.execute({ limit });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe("VALIDATION");
      expect(JSON.stringify(result.error)).toContain("limit");
    },
  );

  it.each(["", "abc", "!!!"])(
    "rejects cursor %j with a VALIDATION error on `after`",
    async (after) => {
      const { search } = await seeded();
      const result = await search.execute({ after });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.error.code).toBe("VALIDATION");
      expect(JSON.stringify(result.error)).toContain("after");
    },
  );

  it("rejects an over-long search term (more than 200 code points)", async () => {
    const { search } = await seeded();
    const ok200 = await search.execute({ q: "😀".repeat(200) });
    expect(ok200.ok).toBe(true);
    const tooLong = await search.execute({ q: "a".repeat(201) });
    expect(tooLong.ok).toBe(false);
    if (tooLong.ok) return;
    expect(tooLong.error.code).toBe("VALIDATION");
    expect(JSON.stringify(tooLong.error)).toContain("q");
  });

  it("accepts a cursor produced by encodeMerchantCursor directly", async () => {
    const { search } = await seeded();
    const after = encodeMerchantCursor({ createdAt: isoAt(3), id: merchantId(3) });
    const page = await run(search, { after });
    expect(page.items.map((r) => r.id)).toEqual([merchantId(2), merchantId(1)]);
  });
});
