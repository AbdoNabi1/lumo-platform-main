import { describe, expect, it, vi } from "vitest";
import { wireCart, type CartController, type WiredCart } from "@platform/cart";
import type { Clock, IdGenerator } from "@platform/contracts";
import { CheckoutItem } from "@platform/checkout";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { CartConsumptionAdapter } from "./cart-consumption.adapter";

/**
 * SF-1 (K1, A1, A5b): the real cart-consumption and cart-snapshot adapter, over a REAL in-memory
 * `wireCart`. A foreign cart is refused before its status is looked at.
 */
const T = "tenant-a";
const SESSION = "00000000-0000-4000-8000-0000000000e1";
const OTHER_SESSION = "00000000-0000-4000-8000-0000000000e2";
const PRODUCT_A = "00000000-0000-4000-8000-0000000000a1";
const PRODUCT_B = "00000000-0000-4000-8000-0000000000a2";
const VARIANT_A = "00000000-0000-4000-8000-0000000000b1";
const VARIANT_A2 = "00000000-0000-4000-8000-0000000000b2";
const CHECKOUT = "00000000-0000-4000-8000-000000000001";
const clock: Clock = { now: () => new Date("2026-12-01T00:00:00.000Z") };

function wire(): WiredCart {
  let n = 0;
  const idGenerator: IdGenerator = { generate: () => `id-${(n += 1)}` };
  return wireCart({ serializer: new InMemoryEventSerializer(), idGenerator, clock });
}

async function newCart(app: WiredCart, sessionRef = SESSION): Promise<string> {
  const created = await app.cart.create({ tenantId: T, sessionRef, currency: "USD" });
  return (created.body as { cartId: string }).cartId;
}

async function addLine(
  app: WiredCart,
  cartId: string,
  productId: string,
  quantity: number,
  variantId?: string,
): Promise<void> {
  const added = await app.cart.add({
    tenantId: T,
    cartId,
    productId,
    quantity,
    unitPriceAmountMinor: 1000,
    currency: "USD",
    ...(variantId === undefined
      ? {}
      : {
          merchandise: {
            variantRef: variantId,
            sku: "SKU",
            title: "Linen mug",
            variantTitle: "Blue",
          },
        }),
  });
  expect(added.status).toBe(200);
}

function item(productId: string, quantity: number, variantId?: string): CheckoutItem {
  const created = CheckoutItem.create(
    productId,
    quantity,
    1000,
    "USD",
    variantId === undefined
      ? undefined
      : { variantRef: variantId, sku: "SKU", title: "Linen mug", variantTitle: "Blue" },
  );
  if (!created.ok) throw new Error("invalid fixture");
  return created.value;
}

async function currentOf(app: WiredCart, sessionRef = SESSION): Promise<unknown> {
  return (await app.cart.getCurrent({ tenantId: T, sessionRef })).body;
}

describe("CartConsumptionAdapter.consume (D1)", () => {
  it("checks out the session's own active cart; the current cart is then none", async () => {
    expect.hasAssertions();
    const app = wire();
    const cartId = await newCart(app);
    await addLine(app, cartId, PRODUCT_A, 2, VARIANT_A);
    const adapter = new CartConsumptionAdapter(app.cart);
    await adapter.consume({
      tenantId: T,
      cartRef: cartId,
      checkoutSessionId: CHECKOUT,
      sessionRef: SESSION,
    });
    expect(await currentOf(app)).toBeNull();
    const after = (await app.cart.get({ tenantId: T, cartId })).body as { status: string };
    expect(after.status).toBe("checked_out");
  });

  it("after consumption a fresh cart can be opened under the same session, with no old lines", async () => {
    expect.hasAssertions();
    const app = wire();
    const cartId = await newCart(app);
    await addLine(app, cartId, PRODUCT_A, 2, VARIANT_A);
    await new CartConsumptionAdapter(app.cart).consume({
      tenantId: T,
      cartRef: cartId,
      checkoutSessionId: CHECKOUT,
      sessionRef: SESSION,
    });
    const freshId = await newCart(app);
    expect(freshId).not.toBe(cartId);
    await addLine(app, freshId, PRODUCT_B, 1);
    const current = (await currentOf(app)) as {
      id: { value?: string } | string;
      items: readonly { productRef: { value: string } }[];
    };
    expect(current.items.map((line) => line.productRef.value)).toEqual([PRODUCT_B]);
  });

  it("an already checked-out cart is the goal reached: it resolves", async () => {
    expect.hasAssertions();
    const app = wire();
    const cartId = await newCart(app);
    await addLine(app, cartId, PRODUCT_A, 1);
    const adapter = new CartConsumptionAdapter(app.cart);
    const input = {
      tenantId: T,
      cartRef: cartId,
      checkoutSessionId: CHECKOUT,
      sessionRef: SESSION,
    };
    await adapter.consume(input);
    await expect(adapter.consume(input)).resolves.toBeUndefined();
  });

  it("an empty cart is refused by Cart and thrown (the caller logs it)", async () => {
    expect.hasAssertions();
    const app = wire();
    const cartId = await newCart(app);
    await expect(
      new CartConsumptionAdapter(app.cart).consume({
        tenantId: T,
        cartRef: cartId,
        checkoutSessionId: CHECKOUT,
        sessionRef: SESSION,
      }),
    ).rejects.toThrow(/check-out/);
  });

  it("another session's cart is never consumed: it throws and the cart stays active", async () => {
    expect.hasAssertions();
    const app = wire();
    const cartId = await newCart(app, OTHER_SESSION);
    await addLine(app, cartId, PRODUCT_A, 1);
    await expect(
      new CartConsumptionAdapter(app.cart).consume({
        tenantId: T,
        cartRef: cartId,
        checkoutSessionId: CHECKOUT,
        sessionRef: SESSION,
      }),
    ).rejects.toThrow(/not the placing session's/);
    const after = (await app.cart.get({ tenantId: T, cartId })).body as { status: string };
    expect(after.status).toBe("active");
  });

  it("an unknown cart throws", async () => {
    expect.hasAssertions();
    const app = wire();
    await expect(
      new CartConsumptionAdapter(app.cart).consume({
        tenantId: T,
        cartRef: "00000000-0000-4000-8000-0000000000ff",
        checkoutSessionId: CHECKOUT,
        sessionRef: SESSION,
      }),
    ).rejects.toThrow(/not readable/);
  });

  it("a draft's synthetic cart ref names no cart: it resolves and calls nothing", async () => {
    expect.hasAssertions();
    const carts = { get: vi.fn(), checkOut: vi.fn() };
    await new CartConsumptionAdapter(carts as unknown as CartController).consume({
      tenantId: T,
      cartRef: "draft:00000000-0000-4000-8000-0000000000d1",
      checkoutSessionId: CHECKOUT,
      sessionRef: SESSION,
    });
    expect(carts.get).not.toHaveBeenCalled();
    expect(carts.checkOut).not.toHaveBeenCalled();
  });

  it("reads and writes the cart in the caller's tenant", async () => {
    expect.hasAssertions();
    const get = vi.fn(() =>
      Promise.resolve({ status: 200, body: { sessionRef: SESSION, status: "active" } }),
    );
    const checkOut = vi.fn(() => Promise.resolve({ status: 200, body: {} }));
    await new CartConsumptionAdapter({ get, checkOut } as unknown as CartController).consume({
      tenantId: T,
      cartRef: "cart-1",
      checkoutSessionId: CHECKOUT,
      sessionRef: SESSION,
    });
    expect(get).toHaveBeenCalledWith({ tenantId: T, cartId: "cart-1" });
    expect(checkOut).toHaveBeenCalledWith({ tenantId: T, cartId: "cart-1" });
  });
});

describe("CartConsumptionAdapter.check (A1/A5b snapshot)", () => {
  async function setup() {
    const app = wire();
    const cartId = await newCart(app);
    await addLine(app, cartId, PRODUCT_A, 2, VARIANT_A);
    await addLine(app, cartId, PRODUCT_B, 1);
    const adapter = new CartConsumptionAdapter(app.cart);
    const check = (items: readonly CheckoutItem[], sessionRef = SESSION, cartRef = cartId) =>
      adapter.check({ tenantId: T, sessionRef, cartRef, items });
    return { app, cartId, adapter, check };
  }

  it("the same lines, in any order, match", async () => {
    expect.hasAssertions();
    const { check } = await setup();
    await expect(check([item(PRODUCT_B, 1), item(PRODUCT_A, 2, VARIANT_A)])).resolves.toBe("match");
  });

  it("a different quantity, a different variant, a missing or an extra line is changed", async () => {
    expect.hasAssertions();
    const { check } = await setup();
    await expect(check([item(PRODUCT_A, 3, VARIANT_A), item(PRODUCT_B, 1)])).resolves.toBe(
      "changed",
    );
    await expect(check([item(PRODUCT_A, 2, VARIANT_A2), item(PRODUCT_B, 1)])).resolves.toBe(
      "changed",
    );
    await expect(check([item(PRODUCT_A, 2, VARIANT_A)])).resolves.toBe("changed");
    await expect(
      check([item(PRODUCT_A, 2, VARIANT_A), item(PRODUCT_B, 1), item(PRODUCT_B, 1)]),
    ).resolves.toBe("changed");
    // A legacy line (no variant) is not the variant line of the same product.
    await expect(check([item(PRODUCT_A, 2), item(PRODUCT_B, 1)])).resolves.toBe("changed");
  });

  it("no lines on either side is changed, never a match", async () => {
    expect.hasAssertions();
    const app = wire();
    const emptyCart = await newCart(app);
    const adapter = new CartConsumptionAdapter(app.cart);
    await expect(
      adapter.check({ tenantId: T, sessionRef: SESSION, cartRef: emptyCart, items: [] }),
    ).resolves.toBe("changed");
    const { check } = await setup();
    await expect(check([])).resolves.toBe("changed");
  });

  it("a checked-out cart of the session is inactive", async () => {
    expect.hasAssertions();
    const { app, cartId, check } = await setup();
    await app.cart.checkOut({ tenantId: T, cartId });
    await expect(check([item(PRODUCT_B, 1), item(PRODUCT_A, 2, VARIANT_A)])).resolves.toBe(
      "inactive",
    );
  });

  it("a foreign session's cart is missing, active or not: ownership is checked before status", async () => {
    expect.hasAssertions();
    const { app, cartId, check } = await setup();
    const same = [item(PRODUCT_B, 1), item(PRODUCT_A, 2, VARIANT_A)];
    await expect(check(same, OTHER_SESSION)).resolves.toBe("missing");
    await app.cart.checkOut({ tenantId: T, cartId });
    await expect(check(same, OTHER_SESSION)).resolves.toBe("missing");
  });

  it("an unknown cart and a draft ref are missing", async () => {
    expect.hasAssertions();
    const { check } = await setup();
    await expect(
      check([item(PRODUCT_A, 1)], SESSION, "00000000-0000-4000-8000-0000000000ff"),
    ).resolves.toBe("missing");
    await expect(
      check([item(PRODUCT_A, 1)], SESSION, "draft:00000000-0000-4000-8000-0000000000d1"),
    ).resolves.toBe("missing");
  });

  it("an infrastructure failure throws instead of answering (the caller fails closed)", async () => {
    expect.hasAssertions();
    const failing = {
      get: () => Promise.resolve({ status: 500, body: { message: "db down: secret" } }),
      checkOut: vi.fn(),
    } as unknown as CartController;
    const adapter = new CartConsumptionAdapter(failing);
    await expect(
      adapter.check({
        tenantId: T,
        sessionRef: SESSION,
        cartRef: "cart-1",
        items: [item(PRODUCT_A, 1)],
      }),
    ).rejects.toThrow(/status 500/);
    await expect(
      adapter.check({
        tenantId: T,
        sessionRef: SESSION,
        cartRef: "cart-1",
        items: [item(PRODUCT_A, 1)],
      }),
    ).rejects.not.toThrow(/secret/);
  });

  it("reads the cart in the caller's tenant", async () => {
    expect.hasAssertions();
    const get = vi.fn(() => Promise.resolve({ status: 404, body: {} }));
    await new CartConsumptionAdapter({ get, checkOut: vi.fn() } as unknown as CartController).check(
      {
        tenantId: T,
        sessionRef: SESSION,
        cartRef: "cart-1",
        items: [item(PRODUCT_A, 1)],
      },
    );
    expect(get).toHaveBeenCalledWith({ tenantId: T, cartId: "cart-1" });
  });
});
