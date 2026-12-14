import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import type {
  AuthenticatedContext,
  AuthenticatedIdentity,
  Cache,
  ClaimsAuthenticator,
  Clock,
  IdempotencyClaim,
  IdempotencyKeyStore,
  IdGenerator,
  Principal,
  RateLimiter,
} from "@platform/contracts";
import type { CheckoutItem, InventoryValidationPort } from "@platform/checkout";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { Cart } from "@platform/cart";
import type { Product, ProductController } from "@platform/catalog";
import type { InventoryController, Warehouse, WarehouseRepository } from "@platform/inventory";
import type { CursorPage, Paginated } from "@platform/types";
import { wireAdmin, type WiredAdmin } from "../composition";
import { InventoryValidationAdapter } from "../infrastructure/cross-context/inventory-validation.adapter";
import { publicCartRoutes, type PublicCartDto } from "./public-cart-routes";
import {
  checkLineStock,
  stockLimitResponse,
  unverifiableLineResponse,
  type StockLine,
} from "./public-cart-stock";
import { createAdminHttpApi } from "./server";
import {
  controllerDriver,
  httpDriver,
  seedCatalogProduct,
  seedSingleVariantProduct,
  type SeededProduct,
} from "./testing/seed-catalog";
import { controllerStockDriver, httpStockDriver, seedStock } from "./testing/seed-stock";

/**
 * SF-1 (D3, A2, A3): the public cart writes enforce the SAME stock rule `CompleteCheckout` enforces,
 * at the moment the line is written, with the quantity the write actually produces. Drives the REAL
 * `wireAdmin()` composition through `RouteDefinition.handle()` (and, for the tenant boundary, the real
 * multi-tenant HTTP pipeline). A refusal never changes the cart.
 */

const clock: Clock = { now: () => new Date("2026-12-01T00:00:00.000Z") };
const T = "tenant-local";
const staff: Principal = { id: "staff-1", kind: "staff", roles: ["admin"], tenantId: T };
const SESSION = "00000000-0000-4000-8000-0000000000e1";

type WireDeps = Parameters<typeof wireAdmin>[0];

function buildAdmin(overrides: Partial<WireDeps> = {}): WiredAdmin {
  let n = 0;
  const idGenerator: IdGenerator = { generate: () => `id-${(n += 1)}` };
  return wireAdmin({
    serializer: new InMemoryEventSerializer(),
    idGenerator,
    clock,
    tenantId: T,
    ...overrides,
  });
}

interface Reply {
  readonly status: number;
  readonly body: unknown;
}

function guest(admin: WiredAdmin, sessionRef = SESSION, tenantId = T) {
  const routes = publicCartRoutes(admin);
  const find = (method: string, path: string) => {
    const found = routes.find((r) => r.method === method && r.path === path);
    if (found === undefined) throw new Error(`no route ${method} ${path}`);
    return found;
  };
  const call = (
    method: string,
    path: string,
    params: Record<string, string>,
    body: unknown,
  ): Promise<Reply> =>
    find(method, path).handle({
      body,
      params,
      query: {},
      context: { tenantId, principal: staff, requestId: "req-1" },
    } as never) as Promise<Reply>;
  return {
    open: async (): Promise<string> => {
      const reply = await call("POST", "/public/carts", {}, { sessionRef, currency: "USD" });
      return (reply.body as PublicCartDto).id;
    },
    add: (cartId: string, body: object) =>
      call("POST", "/public/carts/:cartId/items", { cartId }, { sessionRef, ...body }),
    quantity: (cartId: string, body: object) =>
      call("POST", "/public/carts/:cartId/items/quantity", { cartId }, { sessionRef, ...body }),
  };
}

/** The cart as the repository holds it: lines and total quantity. */
async function snapshotOf(admin: WiredAdmin, cartId: string) {
  const cart = (await admin.publicReads.cart.get({ tenantId: T, cartId })).body as Cart;
  const lines = cart.items.map((line) => [line.lineKey, line.quantity.value] as const);
  return { lines, total: lines.reduce((sum, [, quantity]) => sum + quantity, 0) };
}

/** A published single-variant product with `stock` units at the main location (none when 0). */
async function tracked(
  admin: WiredAdmin,
  sku: string,
  stock: number,
  locationCode?: string,
): Promise<SeededProduct> {
  const product = await seedSingleVariantProduct(
    controllerDriver(admin.publicReads.products, T),
    sku,
    1999,
  );
  if (stock > 0) await stockAt(admin, product, stock, locationCode);
  return product;
}

function stockAt(
  admin: WiredAdmin,
  product: SeededProduct,
  quantity: number,
  locationCode?: string,
  variantId: string = product.variantId,
): Promise<string> {
  return seedStock(controllerStockDriver(admin.inventory, staff, T), {
    productId: product.productId,
    variantId,
    quantity,
    ...(locationCode === undefined ? {} : { locationCode }),
  });
}

function stubSettings(admin: WiredAdmin, cartLineLimit: number | null): void {
  const real = admin.publicReads.checkout.getPublicSettings({ tenantId: T });
  vi.spyOn(admin.publicReads.checkout, "getPublicSettings").mockImplementation(async () => ({
    status: 200,
    body: { ...((await real).body as object), cartLineLimit },
  }));
}

function fieldsOf(reply: Reply): unknown[] {
  return (reply.body as { fields: unknown[] }).fields;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("public cart add — stock at the moment the line is written (D3)", () => {
  it("adds within stock; adds above stock are 422 with the exact envelope, and the cart is unchanged", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const mug = await tracked(admin, "MUG", 2);
    const g = guest(admin);
    const cartId = await g.open();

    const over = await g.add(cartId, {
      productId: mug.productId,
      variantId: mug.variantId,
      quantity: 3,
    });
    const before = await snapshotOf(admin, cartId);

    expect(over.status).toBe(422);
    expect(over.body).toMatchObject({
      code: "VALIDATION",
      message: "Cart limit exceeded",
      retryable: false,
    });
    expect(fieldsOf(over)).toEqual([
      {
        field: "quantity",
        message: "Only 2 available",
        code: "INSUFFICIENT_STOCK",
        available: 2,
        inCart: 0,
      },
    ]);
    expect(before).toEqual({ lines: [], total: 0 });

    const fits = await g.add(cartId, {
      productId: mug.productId,
      variantId: mug.variantId,
      quantity: 2,
    });
    expect(fits.status).toBe(200);
    expect(await snapshotOf(admin, cartId)).toEqual({ lines: [[mug.variantId, 2]], total: 2 });
  });

  it("a refusal leaves the lines and the count exactly as they were (a cart that already holds a line)", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const mug = await tracked(admin, "MUG", 3);
    const g = guest(admin);
    const cartId = await g.open();
    await g.add(cartId, { productId: mug.productId, variantId: mug.variantId, quantity: 2 });
    const before = await snapshotOf(admin, cartId);

    const over = await g.add(cartId, {
      productId: mug.productId,
      variantId: mug.variantId,
      quantity: 2,
    });

    expect(over.status).toBe(422);
    expect(await snapshotOf(admin, cartId)).toEqual(before);
  });

  it("counts what the cart already holds: stock 3, holds 2, adding 2 is refused with inCart 2, adding 1 is fine", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const mug = await tracked(admin, "MUG", 3);
    const g = guest(admin);
    const cartId = await g.open();
    await g.add(cartId, { productId: mug.productId, variantId: mug.variantId, quantity: 2 });

    const over = await g.add(cartId, {
      productId: mug.productId,
      variantId: mug.variantId,
      quantity: 2,
    });
    expect(over.status).toBe(422);
    expect(fieldsOf(over)).toEqual([
      expect.objectContaining({ available: 3, inCart: 2, message: "Only 3 available" }),
    ]);
    expect(
      (await g.add(cartId, { productId: mug.productId, variantId: mug.variantId, quantity: 1 }))
        .status,
    ).toBe(200);
  });

  it("a sold-out variant (no stock at all) is 'Only 0 available'", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const mug = await tracked(admin, "MUG", 0);
    const g = guest(admin);
    const cartId = await g.open();
    const over = await g.add(cartId, {
      productId: mug.productId,
      variantId: mug.variantId,
      quantity: 1,
    });
    expect(over.status).toBe(422);
    expect(fieldsOf(over)).toEqual([
      expect.objectContaining({ message: "Only 0 available", available: 0, inCart: 0 }),
    ]);
  });

  it("an untracked variant and a continue-selling variant are never capped, with no stock rows", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const digital = await tracked(admin, "DIGI", 0);
    const preorder = await tracked(admin, "PRE", 0);
    for (const [product, flags] of [
      [digital, { tracksInventory: false }],
      [preorder, { inventoryPolicy: "continue" as const }],
    ] as const) {
      const updated = await admin.publicReads.products.updateVariant({
        tenantId: T,
        productId: product.productId,
        variantId: product.variantId,
        sku: product.variants[0]?.sku ?? "",
        priceAmountMinor: 1999,
        currency: "USD",
        ...flags,
      });
      expect(updated.status).toBe(200);
    }
    const g = guest(admin);
    const cartId = await g.open();
    for (const product of [digital, preorder]) {
      const added = await g.add(cartId, {
        productId: product.productId,
        variantId: product.variantId,
        quantity: 50,
      });
      expect(added.status).toBe(200);
    }
    expect(await snapshotOf(admin, cartId)).toEqual({
      lines: [
        [digital.variantId, 50],
        [preorder.variantId, 50],
      ],
      total: 100,
    });
  });

  it("the BEST single location decides, not the sum: 3 + 4 across two locations caps at 4", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const mug = await tracked(admin, "MUG", 3);
    await stockAt(admin, mug, 4, "SECOND");
    const g = guest(admin);
    const cartId = await g.open();
    const over = await g.add(cartId, {
      productId: mug.productId,
      variantId: mug.variantId,
      quantity: 5,
    });
    expect(over.status).toBe(422);
    expect(fieldsOf(over)).toEqual([expect.objectContaining({ available: 4 })]);
    expect(
      (await g.add(cartId, { productId: mug.productId, variantId: mug.variantId, quantity: 4 }))
        .status,
    ).toBe(200);
  });

  it("an inactive location's stock is ignored", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const mug = await tracked(admin, "MUG", 2);
    const bigId = await stockAt(admin, mug, 50, "BIG");
    const deactivated = await admin.inventory.deactivateWarehouse(staff, {
      tenantId: T,
      warehouseId: bigId,
    });
    expect(deactivated.status).toBe(200);
    const other = await admin.inventory.registerWarehouse(
      { ...staff, tenantId: "tenant-other" },
      { tenantId: "tenant-other", code: "OTHER", name: "Other" },
    );
    expect(other.status).toBe(201);
    const otherId = (other.body as { warehouseId: string }).warehouseId;
    const active = await admin.publicReads.activeWarehouseIds(T);
    expect(active.has(bigId)).toBe(false);
    expect(active.has(otherId)).toBe(false);
    expect(active.size).toBeGreaterThan(0);
    expect(await admin.publicReads.activeWarehouseIds("tenant-other")).toEqual(new Set([otherId]));
    const g = guest(admin);
    const cartId = await g.open();
    const over = await g.add(cartId, {
      productId: mug.productId,
      variantId: mug.variantId,
      quantity: 3,
    });
    expect(over.status).toBe(422);
    expect(fieldsOf(over)).toEqual([expect.objectContaining({ available: 2 })]);
  });

  it("the shop line limit wins when it is the tighter rule; the stock refusal wins when stock is tighter", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    stubSettings(admin, 3);
    const plenty = await tracked(admin, "PLENTY", 10);
    const scarce = await tracked(admin, "SCARCE", 2);
    const g = guest(admin);
    const cartId = await g.open();

    const limited = await g.add(cartId, {
      productId: plenty.productId,
      variantId: plenty.variantId,
      quantity: 4,
    });
    expect(limited.status).toBe(422);
    expect(fieldsOf(limited)).toEqual([
      { field: "quantity", message: "You can add up to 3 of this item" },
    ]);

    const short = await g.add(cartId, {
      productId: scarce.productId,
      variantId: scarce.variantId,
      quantity: 3,
    });
    expect(short.status).toBe(422);
    expect(fieldsOf(short)).toEqual([
      expect.objectContaining({ code: "INSUFFICIENT_STOCK", available: 2 }),
    ]);
  });

  it("the validator is the SAME instance Checkout uses: an override applies to the cart routes too", async () => {
    expect.hasAssertions();
    const permissive: InventoryValidationPort = {
      validate: () => Promise.resolve({ valid: true }),
    };
    const admin = buildAdmin({ inventoryValidation: permissive });
    expect(admin.publicReads.stockValidation).toBe(permissive);
    const mug = await tracked(admin, "MUG", 1);
    const g = guest(admin);
    const cartId = await g.open();
    expect(
      (await g.add(cartId, { productId: mug.productId, variantId: mug.variantId, quantity: 9 }))
        .status,
    ).toBe(200);
  });

  it("two sizes of one product are capped separately", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const shirt = await seedCatalogProduct(controllerDriver(admin.publicReads.products, T), {
      sku: "SHIRT",
      name: "Shirt",
      options: [{ name: "Size", values: ["S", "L"] }],
      variants: [
        { sku: "SHIRT-S", priceAmountMinor: 100, selection: { Size: "S" } },
        { sku: "SHIRT-L", priceAmountMinor: 100, selection: { Size: "L" } },
      ],
    });
    const [s, l] = shirt.variants;
    await stockAt(admin, shirt, 1, undefined, s?.id);
    await stockAt(admin, shirt, 8, undefined, l?.id);
    const g = guest(admin);
    const cartId = await g.open();
    const smallOver = await g.add(cartId, {
      productId: shirt.productId,
      variantId: s?.id,
      quantity: 2,
    });
    expect(smallOver.status).toBe(422);
    expect(fieldsOf(smallOver)).toEqual([expect.objectContaining({ available: 1 })]);
    expect(
      (await g.add(cartId, { productId: shirt.productId, variantId: l?.id, quantity: 8 })).status,
    ).toBe(200);
  });
});

describe("public cart quantity change — the stock rule on an increase only (D3)", () => {
  it("an increase above stock is refused and the line is unchanged; up to exactly the stock is fine", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const mug = await tracked(admin, "MUG", 4);
    const g = guest(admin);
    const cartId = await g.open();
    await g.add(cartId, { productId: mug.productId, variantId: mug.variantId, quantity: 2 });

    const over = await g.quantity(cartId, {
      productId: mug.productId,
      variantId: mug.variantId,
      quantity: 5,
    });
    expect(over.status).toBe(422);
    expect(fieldsOf(over)).toEqual([
      {
        field: "quantity",
        message: "Only 4 available",
        code: "INSUFFICIENT_STOCK",
        available: 4,
        inCart: 2,
      },
    ]);
    expect(await snapshotOf(admin, cartId)).toEqual({ lines: [[mug.variantId, 2]], total: 2 });

    expect(
      (
        await g.quantity(cartId, {
          productId: mug.productId,
          variantId: mug.variantId,
          quantity: 4,
        })
      ).status,
    ).toBe(200);
  });

  it("a DECREASE is never refused for stock, even when the stock fell below the line, and the validator is not asked", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const mug = await seedSingleVariantProduct(
      controllerDriver(admin.publicReads.products, T),
      "MUG",
      1999,
    );
    const main = await stockAt(admin, mug, 3);
    const g = guest(admin);
    const cartId = await g.open();
    await g.add(cartId, { productId: mug.productId, variantId: mug.variantId, quantity: 3 });
    // Stock is taken away after the cart was filled: 3 in the cart, 1 on the shelf.
    const adjusted = await admin.inventory.adjustStock(staff, {
      tenantId: T,
      productId: mug.productId,
      variantId: mug.variantId,
      warehouseId: main,
      mode: "delta",
      delta: -2,
      actorId: "staff-1",
    });
    expect(adjusted.status).toBe(200);
    const validate = vi.spyOn(admin.publicReads.stockValidation, "validate");

    const lowered = await g.quantity(cartId, {
      productId: mug.productId,
      variantId: mug.variantId,
      quantity: 2,
    });

    expect(lowered.status).toBe(200);
    expect(validate).not.toHaveBeenCalled();
    expect(await snapshotOf(admin, cartId)).toEqual({ lines: [[mug.variantId, 2]], total: 2 });
  });

  it("the shop line limit still refuses a change that stays above it", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const mug = await tracked(admin, "MUG", 10);
    const g = guest(admin);
    const cartId = await g.open();
    await g.add(cartId, { productId: mug.productId, variantId: mug.variantId, quantity: 5 });
    stubSettings(admin, 3);
    const lowerButOver = await g.quantity(cartId, {
      productId: mug.productId,
      variantId: mug.variantId,
      quantity: 4,
    });
    expect(lowerButOver.status).toBe(422);
    expect(fieldsOf(lowerButOver)).toEqual([
      { field: "quantity", message: "You can add up to 3 of this item" },
    ]);
    expect(await snapshotOf(admin, cartId)).toEqual({ lines: [[mug.variantId, 5]], total: 5 });
  });
});

describe("legacy lines (no variant snapshot) in the quantity route (A2)", () => {
  /** A cart holding a pre-variants line: added straight through the cart controller, without merchandise. */
  async function legacyCart(
    admin: WiredAdmin,
    productId: string,
    quantity: number,
  ): Promise<string> {
    const g = guest(admin);
    const cartId = await g.open();
    const added = await admin.publicReads.cart.add({
      tenantId: T,
      cartId,
      productId,
      quantity,
      unitPriceAmountMinor: 1999,
      currency: "USD",
    });
    expect(added.status).toBe(200);
    return cartId;
  }

  it("a single-variant product's legacy line may grow up to the stock, and not past it", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const mug = await tracked(admin, "MUG", 5);
    const cartId = await legacyCart(admin, mug.productId, 2);
    const g = guest(admin);
    expect((await g.quantity(cartId, { productId: mug.productId, quantity: 5 })).status).toBe(200);
    const over = await g.quantity(cartId, { productId: mug.productId, quantity: 6 });
    expect(over.status).toBe(422);
    expect(fieldsOf(over)).toEqual([expect.objectContaining({ available: 5, inCart: 5 })]);
    expect(await snapshotOf(admin, cartId)).toEqual({ lines: [[mug.productId, 5]], total: 5 });
  });

  it("an ambiguous legacy line (the product now has several variants) cannot grow, but can shrink", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const shirt = await seedCatalogProduct(controllerDriver(admin.publicReads.products, T), {
      sku: "SHIRT",
      name: "Shirt",
      options: [{ name: "Size", values: ["S", "L"] }],
      variants: [
        { sku: "SHIRT-S", priceAmountMinor: 100, selection: { Size: "S" } },
        { sku: "SHIRT-L", priceAmountMinor: 100, selection: { Size: "L" } },
      ],
    });
    for (const variant of shirt.variants) await stockAt(admin, shirt, 9, undefined, variant.id);
    const cartId = await legacyCart(admin, shirt.productId, 4);
    const g = guest(admin);

    const grow = await g.quantity(cartId, { productId: shirt.productId, quantity: 5 });
    expect(grow.status).toBe(422);
    expect(fieldsOf(grow)).toEqual([expect.objectContaining({ available: 0, inCart: 4 })]);
    expect(await snapshotOf(admin, cartId)).toEqual({ lines: [[shirt.productId, 4]], total: 4 });

    expect((await g.quantity(cartId, { productId: shirt.productId, quantity: 2 })).status).toBe(
      200,
    );
    expect(await snapshotOf(admin, cartId)).toEqual({ lines: [[shirt.productId, 2]], total: 2 });
  });

  it("a line whose stock check cannot even be built is refused and the cart is unchanged", async () => {
    expect.hasAssertions();
    const validate = vi.fn();
    const changeQuantity = vi.fn();
    const brokenLine = {
      lineKey: "p-1",
      productRef: { value: "p-1" },
      variantRef: undefined,
      quantity: { value: 1 },
      // A price that is not a whole number of minor units: no checkout line can be built from it.
      unitPrice: { amountMinor: 12.5, currency: "USD" },
    };
    const stub = {
      publicReads: {
        cart: {
          get: () =>
            Promise.resolve({
              status: 200,
              body: { sessionRef: SESSION, status: "active", items: [brokenLine] },
            }),
          changeQuantity,
        },
        stockValidation: { validate },
      },
    } as unknown as WiredAdmin;
    const reply = await guest(stub).quantity("cart-1", { productId: "p-1", quantity: 2 });
    expect(reply.status).toBe(422);
    expect(reply.body).toMatchObject({ code: "VALIDATION" });
    expect(validate).not.toHaveBeenCalled();
    expect(changeQuantity).not.toHaveBeenCalled();
  });
});

describe("expectedHeld: a write is refused when the line moved after the stock check (A2)", () => {
  it("an add whose preflight saw 0 is refused when another add landed meanwhile (the cart keeps only that add)", async () => {
    expect.hasAssertions();
    let fire: () => Promise<unknown> = () => Promise.resolve();
    const interleaving: InventoryValidationPort = {
      validate: async () => {
        await fire();
        return { valid: true };
      },
    };
    const admin = buildAdmin({ inventoryValidation: interleaving });
    const mug = await tracked(admin, "MUG", 100);
    const g = guest(admin);
    const cartId = await g.open();
    fire = async () => {
      fire = () => Promise.resolve();
      return admin.publicReads.cart.add({
        tenantId: T,
        cartId,
        productId: mug.productId,
        quantity: 1,
        unitPriceAmountMinor: 1999,
        currency: "USD",
        merchandise: { variantRef: mug.variantId, sku: "MUG", title: "Mug", variantTitle: null },
      });
    };

    const refused = await g.add(cartId, {
      productId: mug.productId,
      variantId: mug.variantId,
      quantity: 2,
    });

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "CONCURRENCY", message: "Cart changed" });
    expect(await snapshotOf(admin, cartId)).toEqual({ lines: [[mug.variantId, 1]], total: 1 });
  });

  it("an apparent decrease (no stock check at all) is refused when the line was lowered meanwhile", async () => {
    expect.hasAssertions();
    const admin = buildAdmin();
    const mug = await tracked(admin, "MUG", 100);
    const g = guest(admin);
    const cartId = await g.open();
    await g.add(cartId, { productId: mug.productId, variantId: mug.variantId, quantity: 5 });
    // The apparent decrease 5 -> 4 would increase 3 -> 4 after this interleaving.
    vi.spyOn(admin.publicReads.checkout, "getPublicSettings").mockImplementationOnce(async () => {
      await admin.publicReads.cart.changeQuantity({
        tenantId: T,
        cartId,
        productId: mug.productId,
        variantId: mug.variantId,
        quantity: 3,
      });
      return {
        status: 200,
        body: { cartLineLimit: null },
      };
    });

    const refused = await g.quantity(cartId, {
      productId: mug.productId,
      variantId: mug.variantId,
      quantity: 4,
    });

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "CONCURRENCY", message: "Cart changed" });
    expect(await snapshotOf(admin, cartId)).toEqual({ lines: [[mug.variantId, 3]], total: 3 });
  });
});

describe("checkLineStock / stockLimitResponse (pure)", () => {
  const line: StockLine = {
    productId: "p-1",
    quantity: 3,
    unitPriceAmountMinor: 1000,
    currency: "USD",
    merchandise: { variantId: "v-1", sku: "S", title: "Mug", variantTitle: "Blue" },
  };

  it("fits when the validator says valid", async () => {
    expect.hasAssertions();
    const validation: InventoryValidationPort = {
      validate: () => Promise.resolve({ valid: true }),
    };
    await expect(checkLineStock(validation, T, line)).resolves.toEqual({ kind: "fits" });
  });

  it("short reports the first line's available, or 0 when the validator names none (a double)", async () => {
    expect.hasAssertions();
    const named: InventoryValidationPort = {
      validate: () =>
        Promise.resolve({
          valid: false,
          reason: "x",
          lines: [{ productId: "p-1", variantId: "v-1", title: "Mug", requested: 3, available: 2 }],
        }),
    };
    const unnamed: InventoryValidationPort = {
      validate: () => Promise.resolve({ valid: false, reason: "x" }),
    };
    await expect(checkLineStock(named, T, line)).resolves.toEqual({ kind: "short", available: 2 });
    await expect(checkLineStock(unnamed, T, line)).resolves.toEqual({
      kind: "short",
      available: 0,
    });
  });

  it("passes exactly one checkout line and the tenant to the validator; a legacy line carries no merchandise", async () => {
    expect.hasAssertions();
    const validate = vi.fn((_items: readonly CheckoutItem[], _tenantId: string) =>
      Promise.resolve({ valid: true }),
    );
    await checkLineStock({ validate }, "tenant-x", line);
    await checkLineStock({ validate }, "tenant-x", { ...line, merchandise: undefined });
    const first = validate.mock.calls[0];
    const second = validate.mock.calls[1];
    expect(first?.[1]).toBe("tenant-x");
    expect(first?.[0]).toHaveLength(1);
    expect(first?.[0][0]?.variantRef).toBe("v-1");
    expect(first?.[0][0]?.quantity).toBe(3);
    expect(second?.[0][0]?.variantRef).toBeUndefined();
  });

  it("a line that cannot be built is invalid, never treated as fitting, and the validator is not asked", async () => {
    expect.hasAssertions();
    const validate = vi.fn(() => Promise.resolve({ valid: true }));
    await expect(checkLineStock({ validate }, T, { ...line, productId: "" })).resolves.toEqual({
      kind: "invalid",
    });
    expect(validate).not.toHaveBeenCalled();
    expect(unverifiableLineResponse().status).toBe(422);
  });

  it("the refusal body carries the available and in-cart counts on the quantity field", () => {
    expect.hasAssertions();
    expect(stockLimitResponse(2, 1)).toEqual({
      status: 422,
      body: {
        code: "VALIDATION",
        message: "Cart limit exceeded",
        retryable: false,
        fields: [
          {
            field: "quantity",
            message: "Only 2 available",
            code: "INSUFFICIENT_STOCK",
            available: 2,
            inCart: 1,
          },
        ],
      },
    });
  });
});

describe("the real validator reads in the caller's tenant only (A3)", () => {
  const PRODUCT = "00000000-0000-4000-8000-0000000000a1";
  const VARIANT = "00000000-0000-4000-8000-0000000000b1";
  const LOCATION = "00000000-0000-4000-8000-0000000000c1";

  /** The same ids in both tenants; only tenant A has a stock row. Every read records its tenant. */
  function recordingDoubles() {
    const seen: { read: string; tenantId: string }[] = [];
    const products: Pick<ProductController, "get"> = {
      get: (input) => {
        seen.push({ read: "product", tenantId: input.tenantId });
        const product = {
          variants: [
            {
              id: { toString: () => VARIANT },
              isStockLimited: () => true,
            },
          ],
        } as unknown as Product;
        return Promise.resolve({ status: 200, body: product });
      },
    };
    const inventory: Pick<InventoryController, "checkAvailability"> = {
      checkAvailability: (input) => {
        seen.push({ read: "availability", tenantId: input.tenantId });
        return Promise.resolve(
          input.tenantId === "tenant-a"
            ? { status: 200, body: { available: 4 } }
            : { status: 404, body: { code: "NOT_FOUND" } },
        );
      },
    };
    const warehouses = {
      list: (_page: CursorPage, tenantId: string): Promise<Paginated<Warehouse>> => {
        seen.push({ read: "warehouse", tenantId });
        return Promise.resolve({
          items: [{ id: { value: LOCATION }, active: true } as unknown as Warehouse],
          pageInfo: { hasNextPage: false, endCursor: null },
        });
      },
    } as unknown as WarehouseRepository;
    return { seen, validator: new InventoryValidationAdapter(products, inventory, warehouses) };
  }

  const stockLine: StockLine = {
    productId: PRODUCT,
    quantity: 2,
    unitPriceAmountMinor: 1000,
    currency: "USD",
    merchandise: { variantId: VARIANT, sku: "S", title: "Mug", variantTitle: null },
  };

  it("identical ids in two tenants: stock exists for A only, A fits and B is short with 0, every read carries its own tenant", async () => {
    expect.hasAssertions();
    const { seen, validator } = recordingDoubles();

    const a = await checkLineStock(validator, "tenant-a", stockLine);
    const b = await checkLineStock(validator, "tenant-b", stockLine);

    expect(a).toEqual({ kind: "fits" });
    expect(b).toEqual({ kind: "short", available: 0 });
    for (const tenantId of ["tenant-a", "tenant-b"]) {
      expect(
        seen.filter((entry) => entry.tenantId === tenantId).map((entry) => entry.read),
      ).toEqual(["warehouse", "product", "availability"]);
    }
    expect(seen).toHaveLength(6);
  });
});

describe("tenant isolation through the real multi-tenant HTTP pipeline (A3 case 8)", () => {
  const identity: AuthenticatedIdentity = { id: "staff-1", kind: "staff", roles: ["admin"] };
  const sessions: Record<string, AuthenticatedContext> = {
    "tok-a": { principal: identity, claims: { tenant_id: "tenant-a" } },
    "tok-b": { principal: identity, claims: { tenant_id: "tenant-b" } },
  };
  let app: FastifyInstance | undefined;
  let counter = 0;
  const ids = { generate: () => `mt-${(counter += 1)}` };

  function infra() {
    const kv = new Map<string, unknown>();
    const cache: Cache = {
      get: <V>(k: string) => Promise.resolve((kv.get(`cache:${k}`) as V | undefined) ?? null),
      set: (k, v) => {
        kv.set(`cache:${k}`, JSON.parse(JSON.stringify(v)));
        return Promise.resolve();
      },
      delete: (k) => {
        kv.delete(`cache:${k}`);
        return Promise.resolve();
      },
      has: (k) => Promise.resolve(kv.has(`cache:${k}`)),
    };
    const idempotencyKeys: IdempotencyKeyStore = {
      claim: (key): Promise<IdempotencyClaim | null> => {
        if (kv.has(`idem:${key}`)) return Promise.resolve(null);
        kv.set(`idem:${key}`, true);
        return Promise.resolve({
          key,
          token: "t",
          release: () => {
            return Promise.resolve(kv.delete(`idem:${key}`));
          },
        });
      },
    };
    const rateLimiter: RateLimiter = {
      consume: () => Promise.resolve({ allowed: true, remaining: 999, retryAfterMs: 0 }),
    };
    const authenticator: ClaimsAuthenticator = {
      verify: (token) => Promise.resolve(sessions[token]?.principal ?? null),
      verifyWithClaims: (token) => Promise.resolve(sessions[token] ?? null),
    };
    return { cache, idempotencyKeys, rateLimiter, authenticator };
  }

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("a tenant cannot see another tenant's product or stock through the cart", async () => {
    expect.hasAssertions();
    const fx = infra();
    const server = await createAdminHttpApi({
      tenantMode: "multi",
      tenantGate: { availability: () => Promise.resolve("active" as const) },
      serializer: new InMemoryEventSerializer(),
      idGenerator: ids,
      clock,
      authenticator: fx.authenticator,
      rateLimiter: fx.rateLimiter,
      idempotencyKeys: fx.idempotencyKeys,
      responseCache: fx.cache,
    });
    app = server;
    const admin = (token: string) => ({
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    });
    const storefront = (tenant: string) => ({
      "x-tenant-id": tenant,
      "content-type": "application/json",
    });
    const post = (url: string, headers: Record<string, string>, payload: unknown) =>
      server.inject({ method: "POST", url: `/api/v1${url}`, headers, payload: payload as object });
    const get = (url: string, headers: Record<string, string>) =>
      server.inject({ method: "GET", url: `/api/v1${url}`, headers });
    const publish = async (token: string, sku: string, stock: number): Promise<SeededProduct> => {
      const product = await seedSingleVariantProduct(
        httpDriver(async (method, url, payload) =>
          method === "GET" ? get(url, admin(token)) : post(url, admin(token), payload ?? {}),
        ),
        sku,
        1999,
      );
      if (stock > 0) {
        await seedStock(
          httpStockDriver(async (method, url, payload) =>
            method === "GET" ? get(url, admin(token)) : post(url, admin(token), payload ?? {}),
          ),
          { productId: product.productId, variantId: product.variantId, quantity: stock },
        );
      }
      return product;
    };
    const cartOf = async (tenant: string, sessionRef: string): Promise<string> =>
      (
        (
          await post("/public/carts", storefront(tenant), { sessionRef, currency: "USD" })
        ).json() as { id: string }
      ).id;
    const add = (
      tenant: string,
      cartId: string,
      sessionRef: string,
      product: SeededProduct,
      quantity: number,
    ) =>
      post(`/public/carts/${cartId}/items`, storefront(tenant), {
        sessionRef,
        productId: product.productId,
        variantId: product.variantId,
        quantity,
      });

    const productA = await publish("tok-a", "MUG-A", 5);
    const productB = await publish("tok-b", "MUG-B", 0);
    const inventoryA = await get("/public/inventory", storefront("tenant-a"));
    const inventoryB = await get("/public/inventory", storefront("tenant-b"));
    expect(inventoryA.statusCode).toBe(200);
    expect(inventoryA.json()).toMatchObject({
      items: [expect.objectContaining({ productId: productA.productId, warehouseActive: true })],
    });
    expect(inventoryB.statusCode).toBe(200);
    expect(inventoryB.json()).toMatchObject({ items: [] });
    const validate = vi.spyOn(InventoryValidationAdapter.prototype, "validate");
    const cartA = await cartOf("tenant-a", "sess-a");
    const cartB = await cartOf("tenant-b", "sess-b");

    // A's own add succeeds.
    expect((await add("tenant-a", cartA, "sess-a", productA, 2)).statusCode).toBe(200);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate.mock.calls[0]?.[1]).toBe("tenant-a");

    // B asking for A's product gets exactly what a nonexistent id gets: no stock fields, no validator call.
    validate.mockClear();
    const foreign = await add("tenant-b", cartB, "sess-b", productA, 1);
    const missing = await add(
      "tenant-b",
      cartB,
      "sess-b",
      { ...productA, productId: "no-such-product" },
      1,
    );
    expect(foreign.statusCode).toBe(422);
    expect(foreign.json()).toEqual(missing.json());
    expect(JSON.stringify(foreign.json())).not.toContain("available");
    expect(JSON.stringify(foreign.json())).not.toContain("inCart");
    expect(validate).not.toHaveBeenCalled();

    // B's own, unstocked product is the stock refusal with available 0.
    const own = await add("tenant-b", cartB, "sess-b", productB, 1);
    expect(own.statusCode).toBe(422);
    expect((own.json() as { fields: unknown[] }).fields).toEqual([
      expect.objectContaining({ code: "INSUFFICIENT_STOCK", available: 0, inCart: 0 }),
    ]);
    expect(validate).toHaveBeenCalledTimes(1);
    expect(validate.mock.calls[0]?.[1]).toBe("tenant-b");
  });
});
