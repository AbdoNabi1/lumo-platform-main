import { describe, expect, it, vi } from "vitest";
import type {
  CollectionSummary,
  CursorPageResult,
  InventoryItemSummary,
  ProductSummary,
  ProductVariantSummary,
} from "./runtime-api";

const getProductBySlug = vi.fn<(slug: string) => Promise<ProductSummary | null>>();
const getCollectionBySlug = vi.fn<(slug: string) => Promise<CollectionSummary | null>>();
const getCollectionProducts =
  vi.fn<
    (
      slug: string,
      first?: number,
      after?: string,
    ) => Promise<CursorPageResult<ProductSummary> | null>
  >();
const getInventory = vi.fn<() => Promise<readonly InventoryItemSummary[] | null>>();
const searchProducts = vi.fn<(query: string) => Promise<readonly ProductSummary[] | null>>();

vi.mock("./runtime-api", () => ({
  getProductBySlug: (slug: string) => getProductBySlug(slug),
  getCollectionBySlug: (slug: string) => getCollectionBySlug(slug),
  getCollectionProducts: (slug: string, first?: number, after?: string) =>
    getCollectionProducts(slug, first, after),
  getInventoryAll: () => getInventory(),
  searchProducts: (query: string) => searchProducts(query),
}));

const {
  resolveProductBySlug,
  resolveCollectionBySlug,
  searchPublishedProducts,
  priceOf,
  AvailabilityBook,
} = await import("./catalog");

function product(overrides: Partial<ProductSummary> = {}): ProductSummary {
  return {
    id: "prod-1",
    sku: "SKU-1",
    name: "Wooden Blocks",
    slug: "wooden-blocks",
    status: "published",
    description: null,
    productType: null,
    tags: [],
    options: [],
    variants: [],
    ...overrides,
  };
}

function variant(overrides: Partial<ProductVariantSummary> = {}): ProductVariantSummary {
  return {
    id: "var-1",
    sku: "SKU-1-STD",
    priceAmountMinor: 1999,
    currency: "USD",
    selection: null,
    title: null,
    compareAtAmountMinor: null,
    sellableWhenOutOfStock: false,
    ...overrides,
  };
}

function collection(overrides: Partial<CollectionSummary> = {}): CollectionSummary {
  return {
    id: "coll-1",
    name: "Featured Toys",
    slug: "featured-toys",
    status: "published",
    productIds: [],
    ...overrides,
  };
}

describe("searchPublishedProducts", () => {
  it("keeps only published products among the search matches", async () => {
    searchProducts.mockResolvedValue([
      product({ id: "a", status: "published" }),
      product({ id: "b", status: "draft" }),
    ]);
    const result = await searchPublishedProducts("wooden");
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.products.map((p: ProductSummary) => p.id)).toEqual(["a"]);
    expect(searchProducts).toHaveBeenCalledWith("wooden");
  });

  it("surfaces an error without falling back to demo data", async () => {
    searchProducts.mockResolvedValue(null);
    expect(await searchPublishedProducts("wooden")).toEqual({ status: "error" });
  });
});

describe("resolveProductBySlug", () => {
  it("resolves a published product by slug", async () => {
    getProductBySlug.mockResolvedValue(product({ slug: "wooden-blocks", status: "published" }));
    const result = await resolveProductBySlug("wooden-blocks");
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.product.slug).toBe("wooden-blocks");
  });

  it("resolves an unlisted product by slug — reachable by its link (Plan 2C-1)", async () => {
    getProductBySlug.mockResolvedValue(product({ slug: "wooden-blocks", status: "unlisted" }));
    const result = await resolveProductBySlug("wooden-blocks");
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.product.status).toBe("unlisted");
  });

  it("treats an unpublished product as not-found — a shopper should not see a draft", async () => {
    getProductBySlug.mockResolvedValue(product({ slug: "wooden-blocks", status: "draft" }));
    expect(await resolveProductBySlug("wooden-blocks")).toEqual({ status: "not-found" });
  });

  it("returns not-found for a slug that doesn't exist", async () => {
    getProductBySlug.mockResolvedValue(null);
    expect(await resolveProductBySlug("wooden-blocks")).toEqual({ status: "not-found" });
  });
});

describe("resolveCollectionBySlug", () => {
  it("resolves a published collection and its published member products for one page", async () => {
    getCollectionBySlug.mockResolvedValue(
      collection({ slug: "featured", productIds: ["a", "b", "c"] }),
    );
    getCollectionProducts.mockResolvedValue({
      items: [
        product({ id: "a", status: "published" }),
        product({ id: "b", status: "draft" }),
        // "c" no longer resolves (stale/deleted) — the route already dropped it server-side.
      ],
      pageInfo: { hasNextPage: false, endCursor: "1" },
    });
    const result = await resolveCollectionBySlug("featured");
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.products.map((p: ProductSummary) => p.id)).toEqual(["a"]);
    expect(result.pageInfo).toEqual({ hasNextPage: false, endCursor: "1" });
  });

  it("forwards the page size and an `after` cursor to the paginated route", async () => {
    getCollectionBySlug.mockResolvedValue(collection({ slug: "featured" }));
    getCollectionProducts.mockResolvedValue({
      items: [],
      pageInfo: { hasNextPage: false, endCursor: null },
    });
    await resolveCollectionBySlug("featured", "5");
    expect(getCollectionProducts).toHaveBeenCalledWith("featured", 24, "5");
  });

  it("treats an unpublished collection as not-found without calling the products route", async () => {
    getCollectionProducts.mockClear();
    getCollectionBySlug.mockResolvedValue(collection({ slug: "featured", status: "draft" }));
    expect(await resolveCollectionBySlug("featured")).toEqual({ status: "not-found" });
    expect(getCollectionProducts).not.toHaveBeenCalled();
  });

  it("returns not-found for a slug that doesn't exist, without calling the products route", async () => {
    getCollectionProducts.mockClear();
    getCollectionBySlug.mockResolvedValue(null);
    expect(await resolveCollectionBySlug("featured")).toEqual({ status: "not-found" });
    expect(getCollectionProducts).not.toHaveBeenCalled();
  });

  it("surfaces an error when the products page call fails", async () => {
    getCollectionBySlug.mockResolvedValue(collection({ slug: "featured" }));
    getCollectionProducts.mockResolvedValue(null);
    expect(await resolveCollectionBySlug("featured")).toEqual({ status: "error" });
  });
});

describe("priceOf (Plan 2C-1: the variant is the only price source)", () => {
  it("one variant: its price and compare-at", () => {
    expect(
      priceOf(
        product({ variants: [variant({ priceAmountMinor: 1999, compareAtAmountMinor: 2999 })] }),
      ),
    ).toEqual({
      status: "ok",
      amountMinor: 1999,
      currency: "USD",
      compareAtMinor: 2999,
      varies: false,
    });
  });

  it("several variants: the lowest price, flagged as varying", () => {
    const result = priceOf(
      product({
        variants: [
          variant({ id: "a", priceAmountMinor: 12000 }),
          variant({ id: "b", priceAmountMinor: 10000 }),
        ],
      }),
    );
    expect(result).toEqual({
      status: "ok",
      amountMinor: 10000,
      currency: "USD",
      compareAtMinor: null,
      varies: true,
    });
  });

  it("compare-at is the lowest-priced variant's own, never another variant's", () => {
    const result = priceOf(
      product({
        variants: [
          variant({ id: "a", priceAmountMinor: 12000, compareAtAmountMinor: 15000 }),
          variant({ id: "b", priceAmountMinor: 10000, compareAtAmountMinor: null }),
        ],
      }),
    );
    expect(result.status === "ok" && result.compareAtMinor).toBeNull();
  });

  it("several variants with one price: not varying", () => {
    const result = priceOf(product({ variants: [variant({ id: "a" }), variant({ id: "b" })] }));
    expect(result.status === "ok" && result.varies).toBe(false);
  });

  it("no variants: unavailable; two currencies: ambiguous", () => {
    expect(priceOf(product({ variants: [] }))).toEqual({ status: "unavailable" });
    expect(
      priceOf(product({ variants: [variant({ id: "a" }), variant({ id: "b", currency: "EGP" })] })),
    ).toEqual({ status: "ambiguous" });
  });
});

describe("AvailabilityBook", () => {
  it("uses the best warehouse for the same product", async () => {
    getInventory.mockResolvedValue([
      {
        id: "i1",
        productId: "prod-1",
        variantId: null,
        warehouseId: "w1",
        onHand: 10,
        reserved: 2,
        available: 8,
      },
      {
        id: "i2",
        productId: "prod-1",
        variantId: null,
        warehouseId: "w2",
        onHand: 5,
        reserved: 0,
        available: 5,
      },
    ]);
    const book = await AvailabilityBook.load();
    expect(book?.resolve("prod-1")).toEqual({ status: "ok", available: 8 });
  });

  it("reports 'unknown' rather than zero for a product with no inventory row", async () => {
    getInventory.mockResolvedValue([]);
    const book = await AvailabilityBook.load();
    expect(book?.resolve("prod-1")).toEqual({ status: "unknown" });
  });

  it("returns null when the API call fails", async () => {
    getInventory.mockResolvedValue(null);
    expect(await AvailabilityBook.load()).toBeNull();
  });
});

describe("AvailabilityBook — per variant (Plan 2B-1)", () => {
  const row = (
    id: string,
    variantId: string | null,
    available: number,
    productId = "prod-1",
  ): InventoryItemSummary => ({
    id,
    productId,
    variantId,
    warehouseId: "w1",
    onHand: available,
    reserved: 0,
    available,
  });

  it("chooses the best active warehouse, resolving exact or sole legacy rows per warehouse", async () => {
    getInventory.mockResolvedValue([
      { ...row("a", "v-m", 5), warehouseId: "w1" },
      { ...row("b", "v-m", 1), warehouseId: "w1" },
      { ...row("c", null, 8), warehouseId: "w2" },
      { ...row("d", "v-m", 99), warehouseId: "w3", warehouseActive: false },
    ]);
    const book = await AvailabilityBook.load();
    expect(book?.resolve("prod-1", "v-m")).toEqual({ status: "ok", available: 8 });
  });

  it("reports zero for inactive-only and ambiguous legacy warehouses", async () => {
    getInventory.mockResolvedValue([
      { ...row("a", null, 9), warehouseId: "w1" },
      { ...row("b", null, 4), warehouseId: "w1" },
      { ...row("c", "v-m", 99), warehouseId: "w2", warehouseActive: false },
    ]);
    const book = await AvailabilityBook.load();
    expect(book?.resolve("prod-1", "v-m")).toEqual({ status: "ok", available: 0 });
    expect(book?.resolve("missing", "v-m")).toEqual({ status: "unknown" });
  });

  it("resolves one variant from its own rows only", async () => {
    getInventory.mockResolvedValue([row("a", "v-m", 5), row("b", "v-l", 2), row("c", "v-m", 1)]);
    const book = await AvailabilityBook.load();

    expect(book?.resolve("prod-1", "v-m")).toEqual({ status: "ok", available: 5 });
    expect(book?.resolve("prod-1", "v-l")).toEqual({ status: "ok", available: 2 });
  });

  it("reads a variant-less (legacy) row as the variant's stock when it is the product's only kind of row", async () => {
    getInventory.mockResolvedValue([row("a", null, 7)]);
    const book = await AvailabilityBook.load();

    expect(book?.resolve("prod-1", "v-only")).toEqual({ status: "ok", available: 7 });
  });

  it("does not let a legacy row stand in for a variant when the product has other variants' rows", async () => {
    getInventory.mockResolvedValue([row("a", null, 7), row("b", "v-m", 5)]);
    const book = await AvailabilityBook.load();

    expect(book?.resolve("prod-1", "v-l")).toEqual({ status: "ok", available: 0 });
    expect(book?.resolve("prod-1", "v-m")).toEqual({ status: "ok", available: 5 });
  });

  it("is unknown for a variant of a product with no rows at all", async () => {
    getInventory.mockResolvedValue([row("a", "v-m", 5, "other")]);
    const book = await AvailabilityBook.load();

    expect(book?.resolve("prod-1", "v-m")).toEqual({ status: "unknown" });
  });

  describe("resolveProduct", () => {
    const variants = (...flags: boolean[]) =>
      flags.map((sellableWhenOutOfStock, index) =>
        variant({ id: `v-${index}`, sellableWhenOutOfStock }),
      );

    it("is unlimited when any variant sells past zero", async () => {
      getInventory.mockResolvedValue([row("a", "v-0", 0)]);
      const book = await AvailabilityBook.load();

      expect(book?.resolveProduct({ id: "prod-1", variants: variants(false, true) })).toEqual({
        status: "ok",
        available: Number.POSITIVE_INFINITY,
      });
    });

    it("otherwise sums the product's variants", async () => {
      getInventory.mockResolvedValue([row("a", "v-0", 3), row("b", "v-1", 4)]);
      const book = await AvailabilityBook.load();

      expect(book?.resolveProduct({ id: "prod-1", variants: variants(false, false) })).toEqual({
        status: "ok",
        available: 7,
      });
    });

    it("counts one legacy pool only once across multiple variants", async () => {
      getInventory.mockResolvedValue([row("a", null, 7)]);
      const book = await AvailabilityBook.load();
      expect(book?.resolveProduct({ id: "prod-1", variants: variants(false, false) })).toEqual({
        status: "ok",
        available: 7,
      });
    });

    it("is unknown when the product has no rows at all", async () => {
      getInventory.mockResolvedValue([]);
      const book = await AvailabilityBook.load();

      expect(book?.resolveProduct({ id: "prod-1", variants: variants(false) })).toEqual({
        status: "unknown",
      });
    });
  });
});
