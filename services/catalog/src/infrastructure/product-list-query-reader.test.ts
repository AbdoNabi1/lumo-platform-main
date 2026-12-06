import { beforeEach, describe, expect, it } from "vitest";
import {
  createProductRepository,
  fid,
  TENANT_A,
  TENANT_B,
  type ProductFixture,
} from "../testing/catalog-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

const variant = (n: number) => [{ id: fid(0x1000 + n), sku: `SKU-${n}` }];

/** One product of each status, monotonic ids (created order). */
function fiveStatuses(): ProductFixture[] {
  const statuses = ["draft", "scheduled", "published", "unlisted", "archived"] as const;
  return statuses.map((status, index) => ({
    id: fid(0x10 + index),
    name: `Mug ${status}`,
    status,
    variants: variant(index),
  }));
}

describe("ProductListQueryReader over InMemoryProductRepository", () => {
  it("status=draft returns only draft; status=archived includes archived; no status keeps all five statuses", async () => {
    const { repo, seed } = createProductRepository();
    await seed(TENANT_A, ...fiveStatuses());
    const draft = await repo.listFiltered({ status: "draft", sort: "created_desc" }, {}, TENANT_A);
    expect(draft.items.map((p) => p.status.value)).toEqual(["draft"]);
    const archived = await repo.listFiltered(
      { status: "archived", sort: "created_desc" },
      {},
      TENANT_A,
    );
    expect(archived.items.map((p) => p.status.value)).toEqual(["archived"]);
    const all = await repo.listFiltered({ sort: "created_asc" }, {}, TENANT_A);
    expect(all.items.map((p) => p.status.value)).toEqual([
      "draft",
      "scheduled",
      "published",
      "unlisted",
      "archived",
    ]);
  });

  it("status=published&query=mug AND-combines", async () => {
    const { repo, seed } = createProductRepository();
    await seed(
      TENANT_A,
      { id: fid(0x10), name: "Blue Mug", status: "published", variants: variant(0) },
      { id: fid(0x11), name: "Blue Plate", status: "published", variants: variant(1) },
      { id: fid(0x12), name: "Red Mug", status: "draft", variants: variant(2) },
    );
    const page = await repo.listFiltered(
      { status: "published", query: "MUG", sort: "created_desc" },
      {},
      TENANT_A,
    );
    expect(page.items.map((p) => p.name)).toEqual(["Blue Mug"]);
    // the free-text query still matches slug and sku like search
    const bySku = await repo.listFiltered({ query: "P-000011", sort: "created_asc" }, {}, TENANT_A);
    expect(bySku.items.map((p) => p.name)).toEqual(["Blue Plate"]);
  });

  it("tag uses has; productType case-insensitive equals; brandId equals", async () => {
    const { repo, seed } = createProductRepository();
    await seed(
      TENANT_A,
      {
        id: fid(0x10),
        name: "A",
        variants: variant(0),
        tags: ["sale", "summer"],
        productType: "Mug",
        brandId: fid(0xb1),
      },
      { id: fid(0x11), name: "B", variants: variant(1), tags: ["winter"], productType: "mugs" },
      { id: fid(0x12), name: "C", variants: variant(2), brandId: fid(0xb2) },
    );
    const byTag = await repo.listFiltered({ tag: "sale", sort: "created_asc" }, {}, TENANT_A);
    expect(byTag.items.map((p) => p.name)).toEqual(["A"]);
    // `has` is an exact element match: a prefix is not a hit
    expect(
      (await repo.listFiltered({ tag: "sal", sort: "created_asc" }, {}, TENANT_A)).items,
    ).toEqual([]);
    const byType = await repo.listFiltered(
      { productType: "MUG", sort: "created_asc" },
      {},
      TENANT_A,
    );
    expect(byType.items.map((p) => p.name)).toEqual(["A"]);
    const byBrand = await repo.listFiltered(
      { brandId: fid(0xb2), sort: "created_asc" },
      {},
      TENANT_A,
    );
    expect(byBrand.items.map((p) => p.name)).toEqual(["C"]);
  });

  it("created_desc pages with id < after, disjoint, no skips or duplicates; created_asc with id > after", async () => {
    const { repo, seed } = createProductRepository();
    const ids = Array.from({ length: 25 }, (_, i) => fid(0x100 + i));
    await seed(
      TENANT_A,
      ...ids.map((id, i): ProductFixture => ({ id, name: `P${i}`, variants: variant(i) })),
    );
    for (const [sort, expected] of [
      ["created_desc", [...ids].reverse()],
      ["created_asc", ids],
    ] as const) {
      const seen: string[] = [];
      let after: string | undefined;
      for (let i = 0; i < 10; i += 1) {
        const page = await repo.listFiltered(
          { sort },
          { first: 10, ...(after === undefined ? {} : { after }) },
          TENANT_A,
        );
        seen.push(...page.items.map((p) => p.id.toString()));
        if (!page.pageInfo.hasNextPage) break;
        after = page.pageInfo.endCursor ?? undefined;
      }
      expect(seen).toEqual(expected);
    }
  });

  it("a valid UUID of a deleted or non-matching product is a boundary, not a failure", async () => {
    const { repo, seed } = createProductRepository();
    await seed(
      TENANT_A,
      { id: fid(0x10), name: "A", variants: variant(0) },
      { id: fid(0x12), name: "B", variants: variant(2) },
      { id: fid(0x14), name: "C", variants: variant(4) },
      { id: fid(0x13), name: "gone", variants: variant(3), deleted: true },
    );
    const desc = await repo.listFiltered({ sort: "created_desc" }, { after: fid(0x13) }, TENANT_A);
    expect(desc.items.map((p) => p.name)).toEqual(["B", "A"]);
    const asc = await repo.listFiltered({ sort: "created_asc" }, { after: fid(0x11) }, TENANT_A);
    expect(asc.items.map((p) => p.name)).toEqual(["B", "C"]);
    const beyond = await repo.listFiltered(
      { sort: "created_asc" },
      { after: fid(0xfff) },
      TENANT_A,
    );
    expect(beyond.items).toEqual([]);
  });

  it("equal filter combinations return the same order across calls", async () => {
    const { repo, seed } = createProductRepository();
    await seed(TENANT_A, ...fiveStatuses());
    const filter = { query: "mug", sort: "created_desc" } as const;
    const first = (await repo.listFiltered(filter, {}, TENANT_A)).items.map((p) => p.id.toString());
    const second = (await repo.listFiltered(filter, {}, TENANT_A)).items.map((p) =>
      p.id.toString(),
    );
    expect(second).toEqual(first);
    expect(first).toEqual([...first].sort().reverse());
  });

  it("deleted products excluded; tenant isolation", async () => {
    const { repo, seed } = createProductRepository();
    await seed(
      TENANT_A,
      { id: fid(0x10), name: "Mine", variants: variant(0) },
      { id: fid(0x11), name: "Deleted", variants: variant(1), deleted: true },
    );
    await seed(TENANT_B, { id: fid(0x20), name: "Theirs", variants: variant(2) });
    const mine = await repo.listFiltered({ sort: "created_desc" }, {}, TENANT_A);
    expect(mine.items.map((p) => p.name)).toEqual(["Mine"]);
    const theirs = await repo.listFiltered({ sort: "created_desc" }, {}, TENANT_B);
    expect(theirs.items.map((p) => p.name)).toEqual(["Theirs"]);
  });
});
