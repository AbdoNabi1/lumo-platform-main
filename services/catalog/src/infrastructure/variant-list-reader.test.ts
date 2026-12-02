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

/** 40 products × 3 variants = 120 variants, ids ascending in creation order. */
function bigCatalog(): ProductFixture[] {
  const products: ProductFixture[] = [];
  for (let p = 0; p < 40; p += 1) {
    products.push({
      id: fid(0x900 + p),
      name: `Product ${p}`,
      variants: [0, 1, 2].map((v) => ({
        id: fid(0x1000 + p * 3 + v),
        sku: `SKU-${p}-${v}`,
      })),
    });
  }
  return products;
}

describe("VariantListReader over InMemoryProductRepository", () => {
  it("120 variants, first 50 → 50 rows and hasNextPage; after returns the next 50 with no overlap; the third page has 20 and ends", async () => {
    const { repo, seed } = createProductRepository();
    await seed(TENANT_A, ...bigCatalog());

    const page1 = await repo.listVariants({ first: 50 }, TENANT_A);
    expect(page1.items).toHaveLength(50);
    expect(page1.pageInfo.hasNextPage).toBe(true);
    expect(page1.pageInfo.endCursor).toBe(page1.items[49]?.variantId);

    const page2 = await repo.listVariants(
      { first: 50, after: page1.pageInfo.endCursor! },
      TENANT_A,
    );
    expect(page2.items).toHaveLength(50);
    expect(page2.pageInfo.hasNextPage).toBe(true);

    const page3 = await repo.listVariants(
      { first: 50, after: page2.pageInfo.endCursor! },
      TENANT_A,
    );
    expect(page3.items).toHaveLength(20);
    expect(page3.pageInfo.hasNextPage).toBe(false);

    const all = [...page1.items, ...page2.items, ...page3.items].map((row) => row.variantId);
    expect(new Set(all).size).toBe(120);
    expect(all).toEqual([...all].sort());
  });

  it("query matches product name, variant sku and barcode case-insensitively", async () => {
    const { repo, seed } = createProductRepository();
    await seed(
      TENANT_A,
      {
        id: fid(1),
        name: "Blue Mug",
        variants: [{ id: fid(0x11), sku: "MUG-1" }],
      },
      {
        id: fid(2),
        name: "Plain Plate",
        variants: [
          { id: fid(0x21), sku: "PLATE-BLUE-1" },
          { id: fid(0x22), sku: "PLATE-2", barcode: "ABC-Blue-99" },
          { id: fid(0x23), sku: "PLATE-3" },
        ],
      },
    );
    const byName = await repo.listVariants({ first: 50, query: "blue mug" }, TENANT_A);
    expect(byName.items.map((row) => row.variantId)).toEqual([fid(0x11)]);

    const all = await repo.listVariants({ first: 50, query: "BLUE" }, TENANT_A);
    expect(all.items.map((row) => row.variantId)).toEqual([fid(0x11), fid(0x21), fid(0x22)]);

    const barcode = await repo.listVariants({ first: 50, query: "abc-blue" }, TENANT_A);
    expect(barcode.items.map((row) => row.variantId)).toEqual([fid(0x22)]);
  });

  it("the sku of variant 2 of a 3-variant product returns only that variant but productVariants lists all three", async () => {
    const { repo, seed } = createProductRepository();
    await seed(TENANT_A, {
      id: fid(2),
      name: "Shirt",
      variants: [
        { id: fid(0x21), sku: "SHIRT-S" },
        { id: fid(0x22), sku: "SHIRT-M" },
        { id: fid(0x23), sku: "SHIRT-L", tracksInventory: false },
      ],
    });
    const page = await repo.listVariants({ first: 50, query: "shirt-m" }, TENANT_A);
    expect(page.items).toHaveLength(1);
    expect(page.items[0]?.variantId).toBe(fid(0x22));
    expect(page.items[0]?.productVariants).toEqual([
      { id: fid(0x21), tracksInventory: true },
      { id: fid(0x22), tracksInventory: true },
      { id: fid(0x23), tracksInventory: false },
    ]);
  });

  it("tracked true returns only tracked, tracked false only untracked", async () => {
    const { repo, seed } = createProductRepository();
    await seed(TENANT_A, {
      id: fid(2),
      name: "Shirt",
      variants: [
        { id: fid(0x21), sku: "S" },
        { id: fid(0x22), sku: "M", tracksInventory: false },
        { id: fid(0x23), sku: "L" },
      ],
    });
    const tracked = await repo.listVariants({ first: 50, tracked: true }, TENANT_A);
    expect(tracked.items.map((row) => row.variantId)).toEqual([fid(0x21), fid(0x23)]);
    const untracked = await repo.listVariants({ first: 50, tracked: false }, TENANT_A);
    expect(untracked.items.map((row) => row.variantId)).toEqual([fid(0x22)]);
    const both = await repo.listVariants({ first: 50 }, TENANT_A);
    expect(both.items).toHaveLength(3);
  });

  it("a deleted product's variants are excluded", async () => {
    const { repo, seed } = createProductRepository();
    await seed(
      TENANT_A,
      { id: fid(1), name: "Live", variants: [{ id: fid(0x11), sku: "LIVE" }] },
      { id: fid(2), name: "Gone", variants: [{ id: fid(0x21), sku: "GONE" }], deleted: true },
    );
    const page = await repo.listVariants({ first: 50 }, TENANT_A);
    expect(page.items.map((row) => row.variantId)).toEqual([fid(0x11)]);
  });

  it("tenant A never sees tenant B's variants", async () => {
    const { repo, seed } = createProductRepository();
    await seed(TENANT_A, { id: fid(1), name: "A", variants: [{ id: fid(0x11), sku: "A-1" }] });
    await seed(TENANT_B, { id: fid(2), name: "B", variants: [{ id: fid(0x21), sku: "B-1" }] });
    const seenByA = await repo.listVariants({ first: 50 }, TENANT_A);
    expect(seenByA.items.map((row) => row.variantId)).toEqual([fid(0x11)]);
    const seenByB = await repo.listVariants({ first: 50 }, TENANT_B);
    expect(seenByB.items.map((row) => row.variantId)).toEqual([fid(0x21)]);
  });

  it("entry carries selection, variantMediaRef, productMediaRefs and the product status", async () => {
    const { repo, seed } = createProductRepository();
    await seed(TENANT_A, {
      id: fid(1),
      name: "Mug",
      status: "archived",
      media: ["asset-1", "asset-2"],
      variants: [
        {
          id: fid(0x11),
          sku: "MUG-RED",
          selection: { Color: "Red", Size: "L" },
          mediaRef: "asset-2",
          inventoryPolicy: "continue",
          barcode: "123",
        },
        { id: fid(0x12), sku: "MUG-PLAIN" },
      ],
    });
    const page = await repo.listVariants({ first: 50 }, TENANT_A);
    expect(page.items[0]).toEqual({
      productId: fid(1),
      variantId: fid(0x11),
      productName: "Mug",
      selection: { Color: "Red", Size: "L" },
      sku: "MUG-RED",
      barcode: "123",
      tracksInventory: true,
      inventoryPolicy: "continue",
      productStatus: "archived",
      variantMediaRef: "asset-2",
      productMediaRefs: ["asset-1", "asset-2"],
      productVariants: [
        { id: fid(0x11), tracksInventory: true },
        { id: fid(0x12), tracksInventory: true },
      ],
    });
    expect(page.items[1]?.selection).toBeNull();
    expect(page.items[1]?.variantMediaRef).toBeNull();
    expect(page.items[1]?.barcode).toBeNull();
  });
});
