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
  it("replays the same absolute stock request after an ambiguous response", async () => {
    use(product());
    inventory.adjustStock
      .mockResolvedValueOnce({ outcome: "error", message: "network" })
      .mockResolvedValueOnce(ok);
    const field = `available-${WAREHOUSE_1}`;
    const first = formFor(product(), { [field]: "7", [`stock-key-${field}`]: "op-1" });
    await saveProductAction(idle, first);
    api.fetchProductInventory.mockResolvedValue({
      outcome: "ok",
      rows: [
        { warehouseId: WAREHOUSE_1, variantId: VARIANT_S, onHand: 7, reserved: 0, available: 7 },
      ],
    });
    const retry = formFor(product(), {
      [field]: "7",
      [`stock-key-${field}`]: "op-1",
      [`stock-retry-${field}`]: "1",
    });
    await saveProductAction(idle, retry);
    expect(inventory.adjustStock).toHaveBeenCalledTimes(2);
    expect(inventory.adjustStock.mock.calls[0]).toEqual(inventory.adjustStock.mock.calls[1]);
  });
  it("sets first stock to exactly seven using adjust", async () => {
    expect.hasAssertions();
    use(product());
    await saveProductAction(idle, formFor(product(), { [`available-${WAREHOUSE_1}`]: "7" }));
    expect(inventory.adjustStock).toHaveBeenCalledWith(
      { productId: PRODUCT_ID, variantId: VARIANT_S, warehouseId: WAREHOUSE_1, available: 7 },
      expect.any(String),
    );
    expect(inventory.receiveStock).not.toHaveBeenCalled();
  });
  it.each([
    ["Arabic-Indic ٥", "٥"],
    ["Eastern Arabic-Indic ۵", "۵"],
    ["ASCII 5", "5"],
  ])("a single variant's quantity typed as %s receives 5", async (_label, typed) => {
    expect.hasAssertions();
    use(product());

    await saveProductAction(idle, formFor(product(), { [`available-${WAREHOUSE_1}`]: typed }));

    expect(inventory.adjustStock).toHaveBeenCalledTimes(1);
    expect(inventory.adjustStock).toHaveBeenCalledWith(
      { productId: PRODUCT_ID, variantId: VARIANT_S, warehouseId: WAREHOUSE_1, available: 5 },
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

    expect(inventory.adjustStock).toHaveBeenCalledWith(
      { productId: PRODUCT_ID, variantId: VARIANT_S, warehouseId: WAREHOUSE_1, available: 3 },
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
      { productId: PRODUCT_ID, variantId: VARIANT_S, warehouseId: WAREHOUSE_1, available: 5 },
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

    expect(inventory.adjustStock).toHaveBeenCalledWith(
      { productId: PRODUCT_ID, variantId: VARIANT_S, warehouseId: WAREHOUSE_1, available: 7 },
      expect.any(String),
    );
  });

  it("carries a refused opening quantity to the new product's page, with its location (F6)", async () => {
    expect.hasAssertions();
    inventory.adjustStock.mockResolvedValue({ outcome: "error", message: "boom" });

    await expect(
      createProductAction(idle, createForm({ [`available-${WAREHOUSE_1}`]: "٧" })),
    ).rejects.toThrow(
      `NEXT_REDIRECT:/products/${PRODUCT_ID}?saved=partial&stock=${WAREHOUSE_1}%3A7`,
    );

    expect(api.createProduct).toHaveBeenCalledTimes(1);
  });

  it("carries only the refused locations of a mixed result, and the saved one separately (F6)", async () => {
    expect.hasAssertions();
    inventory.fetchWarehouses.mockResolvedValue({ outcome: "ok", items: [shop, second] });
    inventory.adjustStock
      .mockResolvedValueOnce(ok)
      .mockResolvedValueOnce({ outcome: "conflict", message: "no" });

    await expect(
      createProductAction(
        idle,
        createForm({ [`available-${WAREHOUSE_1}`]: "4", [`available-${WAREHOUSE_2}`]: "3" }),
      ),
    ).rejects.toThrow(
      `NEXT_REDIRECT:/products/${PRODUCT_ID}?saved=partial&stock=${WAREHOUSE_2}%3A3`,
    );

    expect(inventory.adjustStock).toHaveBeenCalledTimes(2);
  });

  it("carries every opening quantity when the new product cannot be read back (F6)", async () => {
    expect.hasAssertions();
    api.fetchProduct.mockResolvedValue({ outcome: "error", message: "down" });

    await expect(
      createProductAction(idle, createForm({ [`available-${WAREHOUSE_1}`]: "7" })),
    ).rejects.toThrow(
      `NEXT_REDIRECT:/products/${PRODUCT_ID}?saved=partial&stock=${WAREHOUSE_1}%3A7`,
    );

    expectNoStockCall();
  });
});

describe("saveProductAction per-line stock outcomes (R14)", () => {
  const field = `available-${WAREHOUSE_1}`;

  it("writes nothing for a page that posted no quantity (a title-only save): single and rows", async () => {
    expect.hasAssertions();
    use(product());
    const single = await saveProductAction(idle, formFor(product(), { title: "Renamed" }));
    expect(single).toEqual({ status: "success" });

    use(sized());
    const rows = await saveProductAction(
      idle,
      rowsForm(
        sized(),
        [
          { key: "Size=S", price: "150" },
          { key: "Size=M", price: "150" },
        ],
        { stockLocationId: WAREHOUSE_1, title: "Renamed" },
      ),
    );
    expect(rows).toEqual({ status: "success" });
    expectNoStockCall();
    expect(api.fetchProductInventory).not.toHaveBeenCalled();
  });

  it("reports a written line as saved, with the available quantity the server now holds", async () => {
    expect.hasAssertions();
    use(product());

    const state = await saveProductAction(idle, formFor(product(), { [field]: "5" }));

    expect(state).toEqual({
      status: "success",
      stock: [
        {
          field,
          variantId: VARIANT_S,
          rowKey: null,
          locationId: WAREHOUSE_1,
          value: 5,
          outcome: "saved",
          available: 5,
        },
      ],
    });
  });

  it("settles a quantity the server already holds as saved, without a write", async () => {
    expect.hasAssertions();
    use(product());
    api.fetchProductInventory.mockResolvedValue({
      outcome: "ok",
      rows: [
        { warehouseId: WAREHOUSE_1, variantId: VARIANT_S, onHand: 5, reserved: 0, available: 5 },
      ],
    });

    const state = await saveProductAction(idle, formFor(product(), { [field]: "5" }));

    expect(state).toMatchObject({ status: "success", stock: [{ outcome: "saved", available: 5 }] });
    expectNoStockCall();
  });

  it.each([
    ["receive refused with a conflict", "adjustStock", { outcome: "conflict", message: "Nope" }],
    ["receive failing with a server error", "adjustStock", { outcome: "error", message: "boom" }],
    ["a receive that finds the product gone", "adjustStock", { outcome: "not_found" }],
  ] as const)(
    "%s: a field error on the input in the page's words, never the API's, and the line refused",
    async (_label, write, failure) => {
      expect.hasAssertions();
      use(product());
      inventory[write].mockResolvedValue(failure);

      const state = await saveProductAction(idle, formFor(product(), { [field]: "5" }));

      expect(state.status).toBe("error");
      if (state.status !== "error") return;
      expect(state.fieldErrors[field]).toBe(en.productEditor.stockSaveFailed);
      expect(state.message).toContain(en.productEditor.stockSaveFailed);
      expect(JSON.stringify(state)).not.toContain("Nope");
      expect(JSON.stringify(state)).not.toContain("boom");
      expect(state.stock).toEqual([
        expect.objectContaining({ field, outcome: "refused", value: 5 }),
      ]);
    },
  );

  it.each([
    ["an adjust that finds no stock row (404)", { outcome: "not_found" }],
    ["an adjust failing with a server error (500)", { outcome: "error", message: "boom" }],
  ] as const)("%s refuses the line", async (_label, failure) => {
    expect.hasAssertions();
    use(product());
    api.fetchProductInventory.mockResolvedValue({
      outcome: "ok",
      rows: [
        { warehouseId: WAREHOUSE_1, variantId: VARIANT_S, onHand: 2, reserved: 0, available: 2 },
      ],
    });
    inventory.adjustStock.mockResolvedValue(failure);

    const state = await saveProductAction(idle, formFor(product(), { [field]: "5" }));

    expect(state).toMatchObject({
      status: "error",
      fieldErrors: { [field]: en.productEditor.stockSaveFailed },
      stock: [{ field, outcome: "refused" }],
    });
  });

  it("says in words what to do when the rule is 'not below what is committed'", async () => {
    expect.hasAssertions();
    use(product());
    api.fetchProductInventory.mockResolvedValue({
      outcome: "ok",
      rows: [
        { warehouseId: WAREHOUSE_1, variantId: VARIANT_S, onHand: 10, reserved: 4, available: 6 },
      ],
    });
    inventory.adjustStock.mockResolvedValue({
      outcome: "conflict",
      message: "Cannot adjust on-hand below reserved",
    });

    const state = await saveProductAction(idle, formFor(product(), { [field]: "1" }));

    expect(state.status).toBe("error");
    if (state.status !== "error") return;
    expect(state.fieldErrors[field]).toBe(
      `${en.productEditor.stockSaveFailed} ${en.productEditor.stockSaveBelowCommitted}`,
    );
    expect(JSON.stringify(state)).not.toContain("Cannot adjust");
  });

  it("attempts every row: a refused one never stops the next, and each reports its own outcome", async () => {
    expect.hasAssertions();
    use(sized());
    api.fetchProductInventory.mockResolvedValue({
      outcome: "ok",
      rows: [
        { warehouseId: WAREHOUSE_1, variantId: VARIANT_S, onHand: 2, reserved: 0, available: 2 },
        { warehouseId: WAREHOUSE_1, variantId: VARIANT_M, onHand: 3, reserved: 0, available: 3 },
      ],
    });
    inventory.adjustStock.mockImplementation((body: { variantId: string }) =>
      Promise.resolve(body.variantId === VARIANT_S ? { outcome: "error", message: "boom" } : ok),
    );

    const state = await saveProductAction(
      idle,
      rowsForm(
        sized(),
        [
          { key: "Size=S", price: "150", available: "7" },
          { key: "Size=M", price: "150", available: "9" },
        ],
        { stockLocationId: WAREHOUSE_1 },
      ),
    );

    expect(inventory.adjustStock).toHaveBeenCalledTimes(2);
    expect(state.status).toBe("error");
    if (state.status !== "error") return;
    expect(Object.keys(state.fieldErrors)).toEqual(["row-0-available"]);
    expect(state.stock).toEqual([
      {
        field: "row-0-available",
        variantId: VARIANT_S,
        rowKey: "Size=S",
        locationId: WAREHOUSE_1,
        value: 7,
        outcome: "refused",
        unresolved: true,
      },
      {
        field: "row-1-available",
        variantId: VARIANT_M,
        rowKey: "Size=M",
        locationId: WAREHOUSE_1,
        value: 9,
        outcome: "saved",
        available: 9,
      },
    ]);
    // Something was written, so the page is told it was a partial save.
    expect(state.message).toContain(en.productEditor.partiallySaved);
  });

  it("leaves every line notAttempted when an earlier step stops the save", async () => {
    expect.hasAssertions();
    use(product());
    api.updateProduct.mockResolvedValue({ outcome: "conflict", message: "Handle taken" });

    const state = await saveProductAction(
      idle,
      formFor(product(), { [field]: "5", title: "Renamed" }),
    );

    expect(state.status).toBe("error");
    if (state.status !== "error") return;
    expect(state.stock).toEqual([expect.objectContaining({ field, outcome: "notAttempted" })]);
    expectNoStockCall();
  });

  it("names the location it registered for the lone quantity, saved or refused", async () => {
    expect.hasAssertions();
    use(product());
    inventory.fetchWarehouses.mockResolvedValue({ outcome: "ok", items: [] });
    inventory.registerWarehouse.mockResolvedValue({
      outcome: "ok",
      data: { warehouseId: WAREHOUSE_2 },
    });

    const saved = await saveProductAction(idle, formFor(product(), { available: "4" }));
    expect(saved).toMatchObject({
      status: "success",
      stock: [{ field: "available", locationId: WAREHOUSE_2, outcome: "saved", available: 4 }],
    });

    inventory.adjustStock.mockResolvedValue({ outcome: "error", message: "boom" });
    const refused = await saveProductAction(idle, formFor(product(), { available: "4" }));
    expect(refused).toMatchObject({
      status: "error",
      stock: [{ field: "available", locationId: WAREHOUSE_2, outcome: "refused" }],
    });
  });

  it("writes no quantity and reports none when tracking is off", async () => {
    expect.hasAssertions();
    use(product());

    const state = await saveProductAction(
      idle,
      formFor(product(), { [field]: "5", tracksInventory: [] }),
    );

    expect(state).toEqual({ status: "success" });
    expectNoStockCall();
  });
});

describe("saveProductAction stock operation identity (I7)", () => {
  const field = `available-${WAREHOUSE_1}`;
  const keyed = (extra: Record<string, string> = {}, retry = false) =>
    formFor(product(), {
      [field]: "7",
      [`stock-key-${field}`]: "op-1",
      ...(retry ? { [`stock-retry-${field}`]: "1" } : {}),
      ...extra,
    });
  const lineOf = (state: FormState) =>
    state.status === "idle" ? undefined : (state.stock ?? [])[0];

  /** A lost first-location reply: attempt `op-1` registered W1 and adjusted it; the client retries. */
  const unqualified = (retry: boolean, extra: Record<string, string> = {}) =>
    formFor(product(), {
      available: "7",
      "stock-key-available": "op-1",
      ...(retry ? { "stock-retry-available": "1" } : {}),
      ...extra,
    });
  /** The API's idempotent setup: one cached answer per key, a duplicate code is a conflict. */
  const idempotentSetup = () => {
    const cache = new Map<string, unknown>();
    inventory.registerWarehouse.mockImplementation((_input: unknown, key: string) => {
      const known = cache.get(key);
      if (known !== undefined) return Promise.resolve(known);
      const answer =
        cache.size === 0
          ? { outcome: "ok", data: { warehouseId: WAREHOUSE_1 } }
          : { outcome: "conflict", message: "Warehouse code 'SHOP' is already registered" };
      cache.set(key, answer);
      return Promise.resolve(answer);
    });
  };

  it("replays the first-location setup under a key derived from the attempt token", async () => {
    use(product());
    inventory.fetchWarehouses.mockResolvedValue({ outcome: "ok", items: [] });
    await saveProductAction(idle, unqualified(false));
    expect(inventory.registerWarehouse).toHaveBeenCalledWith(expect.anything(), "op-1:location");
  });

  it("never writes a different warehouse when an unqualified first stock is replayed (I7)", async () => {
    use(product());
    idempotentSetup();
    inventory.fetchWarehouses.mockResolvedValue({ outcome: "ok", items: [] });
    await saveProductAction(idle, unqualified(false));
    // the reply is lost; meanwhile W1 was deactivated and W2 is the only active location
    inventory.fetchWarehouses.mockResolvedValue({
      outcome: "ok",
      items: [{ ...shop, status: "inactive" }, second],
    });
    const state = await saveProductAction(idle, unqualified(true));

    // exactly one stock write ever happened: the first attempt's, at W1
    expect(inventory.adjustStock).toHaveBeenCalledTimes(1);
    expect(inventory.adjustStock.mock.calls[0]?.[0]).toMatchObject({
      warehouseId: WAREHOUSE_1,
      available: 7,
    });
    expect(inventory.receiveStock).not.toHaveBeenCalled();
    expect(lineOf(state)).toMatchObject({
      field: "available",
      locationId: WAREHOUSE_1,
      outcome: "refused",
      unresolved: true,
    });
    expect(state).toMatchObject({
      status: "error",
      fieldErrors: { available: en.productEditor.stockLocationChanged },
    });
  });

  it("replays the original resolved request at the same location when it is still active", async () => {
    use(product());
    idempotentSetup();
    inventory.fetchWarehouses.mockResolvedValue({ outcome: "ok", items: [] });
    await saveProductAction(idle, unqualified(false));
    inventory.fetchWarehouses.mockResolvedValue({ outcome: "ok", items: [shop, second] });
    const state = await saveProductAction(idle, unqualified(true));

    const [firstCall, secondCall] = inventory.adjustStock.mock.calls;
    expect(secondCall?.[0]).toMatchObject({ warehouseId: WAREHOUSE_1, available: 7 });
    expect(secondCall?.[1]).toBe(firstCall?.[1]);
    expect(lineOf(state)).toMatchObject({ locationId: WAREHOUSE_1, outcome: "saved" });
  });

  it("refuses an unqualified retry whose location it cannot recover instead of guessing", async () => {
    use(product());
    // another location is the only one, and nothing ties this attempt to a setup of its own
    inventory.fetchWarehouses.mockResolvedValue({ outcome: "ok", items: [second] });
    const state = await saveProductAction(idle, unqualified(true));
    expectNoStockCall();
    expect(lineOf(state)).toMatchObject({ outcome: "refused", unresolved: true });
    expect(state).toMatchObject({
      status: "error",
      fieldErrors: { available: en.productEditor.stockLocationChanged },
    });
  });

  it("still lets a fresh intent (no retry) resolve to the current default location", async () => {
    use(product());
    inventory.fetchWarehouses.mockResolvedValue({ outcome: "ok", items: [second] });
    const state = await saveProductAction(idle, unqualified(false));
    expect(inventory.adjustStock).toHaveBeenCalledWith(
      expect.objectContaining({ warehouseId: WAREHOUSE_2, available: 7 }),
      expect.any(String),
    );
    expect(lineOf(state)).toMatchObject({ locationId: WAREHOUSE_2, outcome: "saved" });
  });

  it("names the recovered location on a retry that an earlier step stopped (notAttempted)", async () => {
    use(product());
    idempotentSetup();
    inventory.fetchWarehouses.mockResolvedValue({ outcome: "ok", items: [] });
    await saveProductAction(idle, unqualified(false));
    inventory.fetchWarehouses.mockResolvedValue({ outcome: "ok", items: [shop] });
    api.updateProduct.mockResolvedValue({ outcome: "conflict", message: "Handle taken" });
    const state = await saveProductAction(idle, unqualified(true, { title: "Renamed" }));
    expect(inventory.adjustStock).toHaveBeenCalledTimes(1);
    expect(lineOf(state)).toMatchObject({ locationId: WAREHOUSE_1, outcome: "notAttempted" });
  });

  it("derives one key per resolved body and the same key for the same body", async () => {
    use(product());
    await saveProductAction(idle, keyed());
    await saveProductAction(idle, keyed({ [field]: "8" }, true));
    await saveProductAction(idle, keyed({}, true));
    const keys = inventory.adjustStock.mock.calls.map((call) => String(call[1]));
    expect(keys[0]).toBe(keys[2]);
    expect(keys[1]).not.toBe(keys[0]);
  });

  it("keeps a retry in doubt when its refusal does not prove the earlier write did not apply", async () => {
    use(product());
    const refuse = async (result: unknown, retry: boolean) => {
      inventory.adjustStock.mockResolvedValueOnce(result);
      return lineOf(await saveProductAction(idle, keyed({}, retry)));
    };
    const forbidden = { outcome: "forbidden" };
    const invalid = { outcome: "invalid", message: "bad", fields: [] };
    const rolledBack = { outcome: "conflict", code: "CONCURRENCY", message: "changed" };
    expect(await refuse(forbidden, false)).toMatchObject({ outcome: "refused" });
    expect(await refuse(forbidden, false)).not.toHaveProperty("unresolved");
    expect(await refuse(forbidden, true)).toMatchObject({ outcome: "refused", unresolved: true });
    expect(await refuse(invalid, true)).toMatchObject({ unresolved: true });
    expect(await refuse(rolledBack, true)).not.toHaveProperty("unresolved");
    expect(await refuse({ outcome: "not_found" }, true)).not.toHaveProperty("unresolved");
  });

  it("lets a retry reach a location that has since been deactivated", async () => {
    use(product());
    inventory.fetchWarehouses.mockResolvedValue({
      outcome: "ok",
      items: [{ ...shop, status: "inactive" }, second],
    });
    const first = await saveProductAction(idle, keyed());
    expect(first).toMatchObject({ status: "error", fieldErrors: { [field]: expect.any(String) } });
    expect(inventory.adjustStock).not.toHaveBeenCalled();
    await saveProductAction(idle, keyed({}, true));
    expect(inventory.adjustStock).toHaveBeenCalledWith(
      expect.objectContaining({ warehouseId: WAREHOUSE_1, available: 7 }),
      expect.any(String),
    );
  });
});

void second;
