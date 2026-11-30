import { beforeEach, describe, expect, it, vi } from "vitest";
import { en } from "@/messages/en";
import type { FormState } from "@/lib/api/mutation";
import type { ProductDetailDto, ProductVariantDto } from "@/lib/api/products";

/**
 * The stock lines of the product editor's one Save (wave 3a-1): digits, which lines are written,
 * the per-line outcomes the action reports, and the localized failures.
 */

const api = vi.hoisted(() => ({
  fetchProduct: vi.fn(),
  createProduct: vi.fn(),
  updateProduct: vi.fn(),
  updateProductVariant: vi.fn(),
  addProductVariant: vi.fn(),
  removeProductVariant: vi.fn(),
  setProductOptions: vi.fn(),
  setProductSeo: vi.fn(),
  setProductBrand: vi.fn(),
  assignProductCategories: vi.fn(),
  publishProduct: vi.fn(),
  unpublishProduct: vi.fn(),
  unlistProduct: vi.fn(),
  attachProductMedia: vi.fn(),
  fetchProductInventory: vi.fn(),
}));

const inventory = vi.hoisted(() => ({
  fetchWarehouses: vi.fn(),
  registerWarehouse: vi.fn(),
  receiveStock: vi.fn(),
  adjustStock: vi.fn(),
}));

const brands = vi.hoisted(() => ({
  fetchBrandsPage: vi.fn(),
  createBrand: vi.fn(),
}));

vi.mock("@/lib/api/products", () => api);
vi.mock("@/lib/api/brands", () => brands);
vi.mock("@/lib/api/inventory", () => inventory);
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`NEXT_REDIRECT:${url}`);
  },
}));
vi.mock("next/headers", () => ({
  cookies: () => Promise.resolve({ get: () => undefined }),
}));

const { createProductAction, saveProductAction } = await import("./actions");

const PRODUCT_ID = "00000000-0000-4000-8000-000000000001";
const VARIANT_S = "00000000-0000-4000-8000-000000000002";
const VARIANT_M = "00000000-0000-4000-8000-000000000003";
const WAREHOUSE_1 = "00000000-0000-4000-8000-000000000004";
const WAREHOUSE_2 = "00000000-0000-4000-8000-000000000005";

const ok = { outcome: "ok", data: {} } as const;
const idle: FormState = { status: "idle" };
const shop = { id: WAREHOUSE_1, code: "SHOP", name: "Shop", status: "active" };
const second = { id: WAREHOUSE_2, code: "B", name: "Warehouse", status: "active" };

const variant = (overrides: Partial<ProductVariantDto> = {}): ProductVariantDto => ({
  id: VARIANT_S,
  sku: "SKU-1",
  priceAmountMinor: 15000,
  currency: "EGP",
  selection: null,
  compareAtAmountMinor: null,
  costAmountMinor: null,
  barcode: null,
  weightGrams: null,
  requiresShipping: true,
  taxable: true,
  tracksInventory: true,
  inventoryPolicy: "deny",
  ...overrides,
});

const product = (overrides: Partial<ProductDetailDto> = {}): ProductDetailDto => ({
  id: PRODUCT_ID,
  sku: "P-ABC123",
  name: "Plush Bear",
  slug: "plush-bear",
  status: "published",
  scheduledAt: null,
  brandId: null,
  categoryIds: [],
  options: [],
  seoTitle: null,
  seoDescription: null,
  description: null,
  productType: null,
  tags: [],
  variants: [variant()],
  mediaAssetIds: [],
  ...overrides,
});

/** Two sizes: the shape the variants table posts as `row-<index>-*`. */
const sized = () =>
  product({
    options: [{ name: "Size", values: ["S", "M"] }],
    variants: [
      variant({ selection: { Size: "S" } }),
      variant({ id: VARIANT_M, sku: "SKU-2", selection: { Size: "M" } }),
    ],
  });

/** A form that mirrors `p` exactly, so only the overrides count as changes. */
function formFor(p: ProductDetailDto, overrides: Record<string, string | string[]> = {}): FormData {
  const v = p.variants[0]!;
  const fields: Record<string, string | string[]> = {
    productId: p.id,
    variantId: v.id,
    hasVariantFields: "1",
    title: p.name,
    handle: p.slug,
    description: p.description ?? "",
    price: (v.priceAmountMinor / 100).toFixed(2),
    compareAtPrice: "",
    costPerItem: "",
    currency: v.currency,
    taxable: "on",
    tracksInventory: v.tracksInventory ? "on" : [],
    continueSelling: v.inventoryPolicy === "continue" ? "on" : [],
    sku: v.sku,
    barcode: "",
    requiresShipping: "on",
    weight: "",
    weightUnit: "g",
    seoTitle: "",
    seoDescription: "",
    status: p.status,
    productType: "",
    vendor: "",
    categoryIds: [],
    tags: "",
    ...overrides,
  };
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    for (const item of Array.isArray(value) ? value : [value]) formData.append(key, item);
  }
  return formData;
}

/** The page form of a product with options: hidden keys, prices and (optionally) quantities. */
function rowsForm(
  p: ProductDetailDto,
  rows: { key: string; price: string; available?: string }[],
  overrides: Record<string, string | string[]> = {},
): FormData {
  const fields: Record<string, string | string[]> = {
    optionsPresent: "1",
    "optionName-0": "Size",
    "optionValue-0": ["S", "M"],
    ...overrides,
  };
  rows.forEach((row, index) => {
    fields[`row-${index}-key`] = row.key;
    fields[`row-${index}-price`] = row.price;
    if (row.available !== undefined) fields[`row-${index}-available`] = row.available;
  });
  return formFor(p, fields);
}

function use(p: ProductDetailDto): void {
  api.fetchProduct.mockResolvedValue({ outcome: "ok", product: p });
}

const stockWrites = () => [
  inventory.receiveStock,
  inventory.adjustStock,
  inventory.registerWarehouse,
];

function expectNoStockCall(): void {
  for (const write of stockWrites()) expect(write).not.toHaveBeenCalled();
}

beforeEach(() => {
  for (const fn of [...Object.values(api), ...Object.values(inventory), ...Object.values(brands)]) {
    fn.mockReset();
  }
  brands.fetchBrandsPage.mockResolvedValue({
    outcome: "ok",
    items: [],
    pageInfo: { hasNextPage: false, endCursor: null },
  });
  inventory.fetchWarehouses.mockResolvedValue({ outcome: "ok", items: [shop] });
  api.fetchProductInventory.mockResolvedValue({ outcome: "ok", rows: [] });
  for (const name of ["registerWarehouse", "receiveStock", "adjustStock"] as const) {
    inventory[name].mockResolvedValue(ok);
  }
  for (const name of [
    "updateProduct",
    "updateProductVariant",
    "addProductVariant",
    "removeProductVariant",
    "setProductOptions",
    "setProductSeo",
    "setProductBrand",
    "assignProductCategories",
    "publishProduct",
    "unpublishProduct",
    "unlistProduct",
  ] as const) {
    api[name].mockResolvedValue(ok);
  }
});

describe("stock quantity digits (A1.3)", () => {
  it.each([
    ["Arabic-Indic ٥", "٥"],
    ["Eastern Arabic-Indic ۵", "۵"],
    ["ASCII 5", "5"],
  ])("a single variant's quantity typed as %s receives 5", async (_label, typed) => {
    expect.hasAssertions();
    use(product());

    await saveProductAction(idle, formFor(product(), { [`available-${WAREHOUSE_1}`]: typed }));

    expect(inventory.receiveStock).toHaveBeenCalledTimes(1);
    expect(inventory.receiveStock).toHaveBeenCalledWith(
      { productId: PRODUCT_ID, variantId: VARIANT_S, warehouseId: WAREHOUSE_1, quantity: 5 },
      expect.any(String),
    );
  });

  it("reads the lone `available` of a shop with no location in Arabic-Indic digits too", async () => {
    expect.hasAssertions();
    use(product());
    inventory.fetchWarehouses.mockResolvedValue({ outcome: "ok", items: [] });
    inventory.registerWarehouse.mockResolvedValue({
      outcome: "ok",
      data: { warehouseId: WAREHOUSE_1 },
    });

    await saveProductAction(idle, formFor(product(), { available: "٣" }));

    expect(inventory.receiveStock).toHaveBeenCalledWith(
      { productId: PRODUCT_ID, variantId: VARIANT_S, warehouseId: WAREHOUSE_1, quantity: 3 },
      expect.any(String),
    );
  });

  it("reads a table row's quantity typed as ۵ and adjusts to 5", async () => {
    expect.hasAssertions();
    use(sized());
    api.fetchProductInventory.mockResolvedValue({
      outcome: "ok",
      rows: [
        { warehouseId: WAREHOUSE_1, variantId: VARIANT_S, onHand: 2, reserved: 0, available: 2 },
      ],
    });

    await saveProductAction(
      idle,
      rowsForm(
        sized(),
        [
          { key: "Size=S", price: "150", available: "۵" },
          { key: "Size=M", price: "150" },
        ],
        { stockLocationId: WAREHOUSE_1 },
      ),
    );

    expect(inventory.adjustStock).toHaveBeenCalledTimes(1);
    expect(inventory.adjustStock).toHaveBeenCalledWith(
      { productId: PRODUCT_ID, variantId: VARIANT_S, warehouseId: WAREHOUSE_1, onHand: 5 },
      expect.any(String),
    );
  });

  it.each(["2.5", "-1", "abc", "٢.٥", "-٣", "1e3"])(
    "refuses %j on the single variant's field, with no API call",
    async (typed) => {
      expect.hasAssertions();
      use(product());
      const field = `available-${WAREHOUSE_1}`;

      const state = await saveProductAction(
        idle,
        formFor(product(), { [field]: typed, title: "Renamed" }),
      );

      expect(state.status).toBe("error");
      if (state.status === "error") {
        expect(state.fieldErrors[field]).toBe(en.formErrors.invalid);
      }
      expectNoStockCall();
      expect(api.updateProduct).not.toHaveBeenCalled();
      expect(inventory.fetchWarehouses).not.toHaveBeenCalled();
    },
  );

  it.each(["2.5", "-1", "abc"])(
    "refuses %j on a table row's field, with no API call",
    async (typed) => {
      expect.hasAssertions();
      use(sized());

      const state = await saveProductAction(
        idle,
        rowsForm(sized(), [
          { key: "Size=S", price: "150", available: typed },
          { key: "Size=M", price: "150" },
        ]),
      );

      expect(state.status).toBe("error");
      if (state.status === "error") {
        expect(state.fieldErrors["row-0-available"]).toBe(en.formErrors.invalid);
      }
      expectNoStockCall();
      expect(inventory.fetchWarehouses).not.toHaveBeenCalled();
    },
  );
});

describe("createProductAction opening quantity (A1.6)", () => {
  function createForm(overrides: Record<string, string>): FormData {
    const formData = new FormData();
    const fields: Record<string, string> = {
      title: "Plush Bear",
      handle: "",
      price: "150",
      currency: "EGP",
      tracksInventory: "on",
      taxable: "on",
      requiresShipping: "on",
      ...overrides,
    };
    for (const [key, value] of Object.entries(fields)) formData.append(key, value);
    return formData;
  }

  beforeEach(() => {
    api.createProduct.mockResolvedValue({ outcome: "ok", data: { id: PRODUCT_ID } });
    api.fetchProduct.mockResolvedValue({ outcome: "ok", product: product() });
  });

  it.each([
    ["blank", ""],
    ["zero", "0"],
    ["Arabic-Indic zero", "٠"],
  ])("writes no stock and shows no error for a %s opening quantity", async (_label, typed) => {
    expect.hasAssertions();

    await expect(
      createProductAction(idle, createForm({ [`available-${WAREHOUSE_1}`]: typed })),
    ).rejects.toThrow(`NEXT_REDIRECT:/products/${PRODUCT_ID}`);

    expect(api.createProduct).toHaveBeenCalledTimes(1);
    expectNoStockCall();
  });

  it("receives a positive opening quantity typed in Arabic-Indic digits", async () => {
    expect.hasAssertions();

    await expect(
      createProductAction(idle, createForm({ [`available-${WAREHOUSE_1}`]: "٧" })),
    ).rejects.toThrow(`NEXT_REDIRECT:/products/${PRODUCT_ID}`);

    expect(inventory.receiveStock).toHaveBeenCalledWith(
      { productId: PRODUCT_ID, variantId: VARIANT_S, warehouseId: WAREHOUSE_1, quantity: 7 },
      expect.any(String),
    );
  });
});

void second;
