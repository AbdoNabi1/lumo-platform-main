import type { CatalogVariantEntry, ProductController } from "@platform/catalog";
import { NotFoundError, ValidationError, toErrorEnvelope } from "@platform/utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CatalogStockProductVariantsReader } from "./stock-product-variants-reader.adapter";
import { CatalogStockVariantSource } from "./catalog-stock-variant-source.adapter";

beforeEach(() => {
  expect.hasAssertions();
});

const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const TENANT = "tenant-a";

function entry(overrides: Partial<CatalogVariantEntry> = {}): CatalogVariantEntry {
  return {
    productId: id(1),
    variantId: id(0x11),
    productName: "Mug",
    selection: null,
    sku: "MUG-1",
    barcode: null,
    tracksInventory: true,
    inventoryPolicy: "deny",
    productStatus: "published",
    variantMediaRef: null,
    productMediaRefs: [],
    productVariants: [{ id: id(0x11), tracksInventory: true }],
    ...overrides,
  };
}

function sourceReturning(status: number, body: unknown) {
  const listVariants = vi.fn((_input: Parameters<ProductController["listVariants"]>[0]) =>
    Promise.resolve({ status, body }),
  );
  return { listVariants, source: new CatalogStockVariantSource({ listVariants }) };
}

describe("CatalogStockVariantSource", () => {
  it("maps CatalogVariantEntry to StockVariantEntry: variantTitle is the selection values joined ' / ', null without options", async () => {
    const { source } = sourceReturning(200, {
      items: [
        entry({ selection: { Color: "Red", Size: "L" } }),
        entry({ variantId: id(0x12), selection: null }),
      ],
      pageInfo: { hasNextPage: false, endCursor: id(0x12) },
    });
    const page = await source.listVariants({ first: 50 }, TENANT);
    expect(page.items.map((row) => row.variantTitle)).toEqual(["Red / L", null]);
    expect(page.items[0]).toEqual({
      productId: id(1),
      variantId: id(0x11),
      productTitle: "Mug",
      variantTitle: "Red / L",
      sku: "MUG-1",
      barcode: null,
      tracksInventory: true,
      inventoryPolicy: "deny",
      productStatus: "published",
      imageAssetCandidates: [],
      productVariants: [{ id: id(0x11), tracksInventory: true }],
    });
    expect(page.pageInfo).toEqual({ hasNextPage: false, endCursor: id(0x12) });
  });

  it("imageAssetCandidates = variant media first, then product media in order", async () => {
    const { source } = sourceReturning(200, {
      items: [
        entry({ variantMediaRef: "asset-v", productMediaRefs: ["asset-1", "asset-2"] }),
        entry({ variantId: id(0x12), productMediaRefs: ["asset-1"] }),
      ],
      pageInfo: { hasNextPage: false, endCursor: null },
    });
    const page = await source.listVariants({ first: 50 }, TENANT);
    expect(page.items.map((row) => row.imageAssetCandidates)).toEqual([
      ["asset-v", "asset-1", "asset-2"],
      ["asset-1"],
    ]);
  });

  it("passes query, tracked, after, first and tenantId through, omitting what is absent", async () => {
    const { source, listVariants } = sourceReturning(200, {
      items: [],
      pageInfo: { hasNextPage: false, endCursor: null },
    });
    await source.listVariants({ first: 25, query: "blue", tracked: true, after: id(0x20) }, TENANT);
    await source.listVariants({ first: 10 }, "tenant-b");
    expect(listVariants.mock.calls[0]?.[0]).toEqual({
      tenantId: TENANT,
      first: 25,
      query: "blue",
      tracked: true,
      after: id(0x20),
    });
    expect(listVariants.mock.calls[1]?.[0]).toEqual({ tenantId: "tenant-b", first: 10 });
  });

  it("a catalog refusal (422) is rethrown as ValidationError, not swallowed", async () => {
    const refusal = toErrorEnvelope(
      new ValidationError("Invalid cursor", [{ field: "after", message: "must be a variant id" }]),
    );
    const { source } = sourceReturning(422, refusal);
    const failure = await source.listVariants({ first: 1, after: "x" }, TENANT).catch((e) => e);
    expect(failure).toBeInstanceOf(ValidationError);
    expect((failure as ValidationError).fields).toEqual([
      { field: "after", message: "must be a variant id" },
    ]);
    const other = sourceReturning(500, {});
    await expect(other.source.listVariants({ first: 1 }, TENANT)).rejects.toThrow(/status 500/);
  });
});

describe("CatalogStockProductVariantsReader (R6)", () => {
  function productBody(variants: { id: string; tracks: boolean }[], deleted = false) {
    return {
      deleted,
      variants: variants.map((variant) => ({
        id: { toString: () => variant.id },
        attributes: { tracksInventory: variant.tracks },
      })),
    };
  }
  function readerOver(respond: (input: { tenantId: string; productId: string }) => unknown) {
    const get = vi.fn((input: { tenantId: string; productId: string }) =>
      Promise.resolve(respond(input) as { status: number; body: unknown }),
    );
    return {
      get,
      reader: new CatalogStockProductVariantsReader({ get } as Pick<ProductController, "get">),
    };
  }

  it("forwards the tenant and product id and projects the FULL current variant set", async () => {
    const { reader, get } = readerOver(() => ({
      status: 200,
      body: productBody([
        { id: id(0x21), tracks: true },
        { id: id(0x22), tracks: false },
        { id: id(0x23), tracks: true },
      ]),
    }));
    const variants = await reader.find(TENANT, id(2));
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledWith({ tenantId: TENANT, productId: id(2) });
    expect(variants).toEqual([
      { id: id(0x21), tracksInventory: true },
      { id: id(0x22), tracksInventory: false },
      { id: id(0x23), tracksInventory: true },
    ]);
  });

  it("an untracked or single variant is still reported (no write validation, no tracked requirement)", async () => {
    const { reader } = readerOver(() => ({
      status: 200,
      body: productBody([{ id: id(0x51), tracks: false }]),
    }));
    expect(await reader.find(TENANT, id(5))).toEqual([{ id: id(0x51), tracksInventory: false }]);
  });

  it("a missing, deleted or foreign product is null", async () => {
    const missing = readerOver(() => ({ status: 404, body: {} }));
    expect(await missing.reader.find(TENANT, id(9))).toBeNull();
    const deleted = readerOver(() => ({
      status: 200,
      body: productBody([{ id: id(0x61), tracks: true }], true),
    }));
    expect(await deleted.reader.find(TENANT, id(6))).toBeNull();
    const foreign = readerOver((input) =>
      input.tenantId === TENANT
        ? { status: 404, body: {} }
        : { status: 200, body: productBody([]) },
    );
    expect(await foreign.reader.find(TENANT, id(7))).toBeNull();
  });

  it("a non-UUID id (Prisma P2023) is null; any other failure propagates and nothing is fabricated", async () => {
    const invalid = new CatalogStockProductVariantsReader({
      get: () => Promise.reject(Object.assign(new Error("bad id"), { code: "P2023" })),
    } as unknown as Pick<ProductController, "get">);
    expect(await invalid.find(TENANT, "nope")).toBeNull();

    const server = readerOver(() => ({ status: 500, body: {} }));
    await expect(server.reader.find(TENANT, id(1))).rejects.toThrow(/status 500/);
    const boom = new CatalogStockProductVariantsReader({
      get: () => Promise.reject(new NotFoundError("db down")),
    } as unknown as Pick<ProductController, "get">);
    await expect(boom.find(TENANT, id(1))).rejects.toThrow("db down");
  });
});
