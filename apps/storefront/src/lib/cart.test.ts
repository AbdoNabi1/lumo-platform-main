import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CartSummary, CurrentCartResponse, ProductSummary } from "./runtime-api";

const getCurrentCart = vi.fn<() => Promise<{ status: number; body: CurrentCartResponse | null }>>();
const getProducts = vi.fn<() => Promise<readonly ProductSummary[] | null>>();

vi.mock("./runtime-api", () => ({
  getCurrentCart: () => getCurrentCart(),
  getProducts: () => getProducts(),
}));

const { resolveCurrentCart } = await import("./cart");

beforeEach(() => {
  getCurrentCart.mockReset();
  getProducts.mockReset();
});

function cart(overrides: Partial<CartSummary> = {}): CartSummary {
  return {
    id: "cart-1",
    status: "active",
    currency: "USD",
    isGuest: true,
    items: [],
    subtotalAmountMinor: 0,
    ...overrides,
  };
}

/** A cart line written before variants were tracked (Plan 2A): the four variant fields are null. */
const LEGACY_LINE = { variantId: null, sku: null, title: null, variantTitle: null } as const;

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

describe("resolveCurrentCart — line pictures (Plan 2C-3)", () => {
  const lineOf = (extra: Record<string, unknown>) => ({
    productId: "prod-1",
    variantId: "variant-l",
    sku: "SKU-1-L",
    title: "Wooden Blocks",
    variantTitle: "L",
    quantity: 1,
    unitPriceAmountMinor: 1200,
    currency: "USD",
    lineTotalAmountMinor: 1200,
    ...extra,
  });

  it("carries each line's picture url, or null when the API sent none", async () => {
    getCurrentCart.mockResolvedValue({
      status: 200,
      body: {
        cart: cart({
          items: [
            lineOf({ imageUrl: "https://cdn.example.test/l.webp" }),
            lineOf({ variantId: "variant-m", imageUrl: null }),
            lineOf({ variantId: "variant-s" }),
          ],
        }),
      },
    });
    getProducts.mockResolvedValue([product({ id: "prod-1" })]);

    const result = await resolveCurrentCart("session-1");

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.lines.map((l) => l.imageUrl)).toEqual([
      "https://cdn.example.test/l.webp",
      null,
      null,
    ]);
  });
});

describe("resolveCurrentCart — stock policy", () => {
  it("resolves a sole legacy variant without changing the null cart identity", async () => {
    const item = {
      productId: "prod-1",
      ...LEGACY_LINE,
      quantity: 2,
      unitPriceAmountMinor: 500,
      currency: "USD",
      lineTotalAmountMinor: 1000,
    };
    const sole = {
      id: "only",
      sku: "x",
      priceAmountMinor: 1,
      currency: "USD",
      selection: null,
      title: null,
      compareAtAmountMinor: null,
      sellableWhenOutOfStock: false,
    };
    getCurrentCart.mockResolvedValue({ status: 200, body: { cart: cart({ items: [item] }) } });
    getProducts.mockResolvedValue([product({ variants: [sole] })]);
    const result = await resolveCurrentCart("s");
    expect(result.status).toBe("ok");
    if (result.status === "ok")
      expect(result.lines[0]).toMatchObject({
        variantId: null,
        inventoryVariantId: "only",
        sellableWhenOutOfStock: false,
      });
  });

  it("preserves each matched policy without replacing line identity or price snapshots", async () => {
    const variant = (id: string, sellableWhenOutOfStock: boolean) => ({
      id,
      sku: id,
      priceAmountMinor: 1,
      currency: "USD",
      selection: null,
      title: null,
      compareAtAmountMinor: null,
      sellableWhenOutOfStock,
    });
    const line = (variantId: string | null) => ({
      productId: "prod-1",
      ...LEGACY_LINE,
      variantId,
      quantity: 2,
      unitPriceAmountMinor: 500,
      currency: "USD",
      lineTotalAmountMinor: 1000,
    });
    getCurrentCart.mockResolvedValue({
      status: 200,
      body: {
        cart: cart({ items: [line("v1"), line("v2"), line("missing"), line(null), line("v3")] }),
      },
    });
    getProducts.mockResolvedValue([
      product({
        variants: [
          variant("v1", false),
          variant("v2", true),
          {
            id: "v3",
            sku: "v3",
            priceAmountMinor: 1,
            currency: "USD",
            selection: null,
            title: null,
            compareAtAmountMinor: null,
          } as ProductSummary["variants"][number],
        ],
      }),
    ]);
    const result = await resolveCurrentCart("s");
    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.lines.map((l) => l.sellableWhenOutOfStock)).toEqual([
      false,
      true,
      undefined,
      undefined,
      undefined,
    ]);
    expect(result.lines[0]).toMatchObject({
      variantId: "v1",
      unitPriceAmountMinor: 500,
      lineTotalAmountMinor: 1000,
    });
  });
});

describe("resolveCurrentCart", () => {
  it("resolves an existing cart and joins its lines to Catalog product names", async () => {
    getCurrentCart.mockResolvedValue({
      status: 200,
      body: {
        cart: cart({
          items: [
            {
              productId: "prod-1",
              ...LEGACY_LINE,
              quantity: 2,
              unitPriceAmountMinor: 1500,
              currency: "USD",
              lineTotalAmountMinor: 3000,
            },
          ],
          subtotalAmountMinor: 3000,
        }),
      },
    });
    getProducts.mockResolvedValue([
      product({ id: "prod-1", name: "Wooden Blocks", slug: "wooden-blocks" }),
    ]);

    const result = await resolveCurrentCart("session-1");

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.lines).toEqual([
      {
        productId: "prod-1",
        variantId: null,
        variantTitle: null,
        name: "Wooden Blocks",
        slug: "wooden-blocks",
        quantity: 2,
        unitPriceAmountMinor: 1500,
        currency: "USD",
        lineTotalAmountMinor: 3000,
        imageUrl: null,
      },
    ]);
  });

  it("Plan 2A: a variant line keeps its variant id and label, and its snapshotted title wins over Catalog's", async () => {
    getCurrentCart.mockResolvedValue({
      status: 200,
      body: {
        cart: cart({
          items: [
            {
              productId: "prod-1",
              variantId: "variant-l",
              sku: "SKU-1-L",
              title: "Wooden Blocks (as sold)",
              variantTitle: "L",
              quantity: 1,
              unitPriceAmountMinor: 1200,
              currency: "USD",
              lineTotalAmountMinor: 1200,
            },
          ],
        }),
      },
    });
    getProducts.mockResolvedValue([product({ id: "prod-1" })]);

    const result = await resolveCurrentCart("session-1");

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.lines[0]).toMatchObject({
      productId: "prod-1",
      variantId: "variant-l",
      variantTitle: "L",
      name: "Wooden Blocks (as sold)",
      slug: "wooden-blocks",
    });
  });

  it("resolves a line by variant id when the product id itself doesn't match", async () => {
    getCurrentCart.mockResolvedValue({
      status: 200,
      body: {
        cart: cart({
          items: [
            {
              productId: "variant-1",
              ...LEGACY_LINE,
              quantity: 1,
              unitPriceAmountMinor: 999,
              currency: "USD",
              lineTotalAmountMinor: 999,
            },
          ],
        }),
      },
    });
    getProducts.mockResolvedValue([
      product({
        id: "prod-1",
        variants: [
          {
            id: "variant-1",
            sku: "SKU-1-A",
            priceAmountMinor: 999,
            currency: "USD",
            selection: null,
            title: null,
            compareAtAmountMinor: null,
            sellableWhenOutOfStock: false,
          },
        ],
      }),
    ]);

    const result = await resolveCurrentCart("session-1");

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.lines[0]?.name).toBe("Wooden Blocks");
    expect(result.lines[0]).toMatchObject({
      productId: "variant-1",
      variantId: null,
      inventoryProductId: "prod-1",
      inventoryVariantId: "variant-1",
    });
  });

  it("does not fabricate a name when the product can't be resolved", async () => {
    getCurrentCart.mockResolvedValue({
      status: 200,
      body: {
        cart: cart({
          items: [
            {
              productId: "gone",
              ...LEGACY_LINE,
              quantity: 1,
              unitPriceAmountMinor: 500,
              currency: "USD",
              lineTotalAmountMinor: 500,
            },
          ],
        }),
      },
    });
    getProducts.mockResolvedValue([]);

    const result = await resolveCurrentCart("session-1");

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.lines[0]).toMatchObject({ name: null, slug: null });
  });

  it("still resolves the cart when the Catalog call fails — names just come back null", async () => {
    getCurrentCart.mockResolvedValue({
      status: 200,
      body: {
        cart: cart({
          items: [
            {
              productId: "prod-1",
              ...LEGACY_LINE,
              quantity: 1,
              unitPriceAmountMinor: 500,
              currency: "USD",
              lineTotalAmountMinor: 500,
            },
          ],
        }),
      },
    });
    getProducts.mockResolvedValue(null);

    const result = await resolveCurrentCart("session-1");

    expect(result.status).toBe("ok");
    if (result.status !== "ok") return;
    expect(result.lines[0]?.name).toBeNull();
  });

  it("reports empty (never an error) when the session has no cart yet", async () => {
    getCurrentCart.mockResolvedValue({ status: 200, body: { cart: null } });
    getProducts.mockResolvedValue([]);

    expect(await resolveCurrentCart("session-1")).toEqual({ status: "empty" });
  });

  it("reports empty WITHOUT calling the Runtime API when there is no session at all", async () => {
    const result = await resolveCurrentCart(undefined);

    expect(result).toEqual({ status: "empty" });
    expect(getCurrentCart).not.toHaveBeenCalled();
    expect(getProducts).not.toHaveBeenCalled();
  });

  it("reports error when the cart call fails outright (network/5xx)", async () => {
    getCurrentCart.mockResolvedValue({ status: 0, body: null });
    getProducts.mockResolvedValue([]);

    expect(await resolveCurrentCart("session-1")).toEqual({ status: "error" });
  });
});
