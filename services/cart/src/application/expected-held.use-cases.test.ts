import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireCart, type WiredCart } from "../composition";
import type { Cart } from "../domain/cart";

/**
 * SF-1 (A2): `expectedHeld` is the quantity the CALLER saw on the line when it validated stock. Inside
 * the write unit of work the use cases compare it with the line's actual quantity (absent = 0); a
 * mismatch is a refused write, never a silent one. It is an internal input, not part of any public
 * body schema.
 */
const T = "tenant-a";
const SESSION = "00000000-0000-4000-8000-0000000000e1";
const PRODUCT = "00000000-0000-4000-8000-0000000000a1";
const VARIANT = "00000000-0000-4000-8000-0000000000b1";
const clock: Clock = { now: () => new Date("2026-12-01T00:00:00.000Z") };

function wire(): WiredCart {
  let n = 0;
  const idGenerator: IdGenerator = { generate: () => `id-${(n += 1)}` };
  return wireCart({ serializer: new InMemoryEventSerializer(), idGenerator, clock });
}

const merchandise = {
  variantRef: VARIANT,
  sku: "SKU-1",
  title: "Linen mug",
  variantTitle: "Blue",
};

async function cartWith(app: WiredCart, quantity: number): Promise<string> {
  const created = await app.cart.create({ tenantId: T, sessionRef: SESSION, currency: "USD" });
  const cartId = (created.body as { cartId: string }).cartId;
  if (quantity > 0) {
    await app.cart.add({
      tenantId: T,
      cartId,
      productId: PRODUCT,
      quantity,
      unitPriceAmountMinor: 1000,
      currency: "USD",
      merchandise,
    });
  }
  return cartId;
}

async function heldOf(app: WiredCart, cartId: string): Promise<number> {
  const cart = (await app.cart.get({ tenantId: T, cartId })).body as Cart;
  return cart.items.find((line) => line.lineKey === VARIANT)?.quantity.value ?? 0;
}

const add = (app: WiredCart, cartId: string, quantity: number, expectedHeld?: number) =>
  app.cart.add({
    tenantId: T,
    cartId,
    productId: PRODUCT,
    quantity,
    unitPriceAmountMinor: 1000,
    currency: "USD",
    merchandise,
    ...(expectedHeld === undefined ? {} : { expectedHeld }),
  });

const change = (app: WiredCart, cartId: string, quantity: number, expectedHeld?: number) =>
  app.cart.changeQuantity({
    tenantId: T,
    cartId,
    productId: PRODUCT,
    variantId: VARIANT,
    quantity,
    ...(expectedHeld === undefined ? {} : { expectedHeld }),
  });

describe("AddItem expectedHeld (A2)", () => {
  it("writes when the line holds what the caller saw (an absent line is 0)", async () => {
    expect.hasAssertions();
    const app = wire();
    const empty = await cartWith(app, 0);
    expect((await add(app, empty, 2, 0)).status).toBe(200);
    expect(await heldOf(app, empty)).toBe(2);
    expect((await add(app, empty, 1, 2)).status).toBe(200);
    expect(await heldOf(app, empty)).toBe(3);
  });

  it("refuses with 409 CONCURRENCY and saves nothing when another add landed after the caller looked", async () => {
    expect.hasAssertions();
    const app = wire();
    const cartId = await cartWith(app, 0);
    // The caller saw held 0 and validated; another add lands; the caller's write must not stack on it.
    await add(app, cartId, 1);
    const refused = await add(app, cartId, 2, 0);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "CONCURRENCY", message: "Cart changed" });
    expect(await heldOf(app, cartId)).toBe(1);
  });

  it("with no expectedHeld the add behaves exactly as before", async () => {
    expect.hasAssertions();
    const app = wire();
    const cartId = await cartWith(app, 1);
    expect((await add(app, cartId, 2)).status).toBe(200);
    expect(await heldOf(app, cartId)).toBe(3);
  });

  it("the shop line limit is still enforced when expectedHeld matches", async () => {
    expect.hasAssertions();
    const app = wire();
    const cartId = await cartWith(app, 1);
    const refused = await app.cart.add({
      tenantId: T,
      cartId,
      productId: PRODUCT,
      quantity: 3,
      unitPriceAmountMinor: 1000,
      currency: "USD",
      merchandise,
      maxLineQuantity: 3,
      expectedHeld: 1,
    });
    expect(refused.status).toBe(422);
    expect(await heldOf(app, cartId)).toBe(1);
  });
});

describe("ChangeItemQuantity expectedHeld (A2)", () => {
  it("writes when the line holds what the caller saw", async () => {
    expect.hasAssertions();
    const app = wire();
    const cartId = await cartWith(app, 3);
    expect((await change(app, cartId, 5, 3)).status).toBe(200);
    expect(await heldOf(app, cartId)).toBe(5);
  });

  it("refuses an apparent DECREASE too when the line moved after the caller looked", async () => {
    expect.hasAssertions();
    const app = wire();
    const cartId = await cartWith(app, 3);
    // The caller saw 3 and is lowering to 2 (a decrease skips the stock check); meanwhile the line
    // was raised to 5: "lowering to 2" is no longer a decrease the caller's check covered.
    await change(app, cartId, 5);
    const refused = await change(app, cartId, 4, 3);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "CONCURRENCY", message: "Cart changed" });
    expect(await heldOf(app, cartId)).toBe(5);
  });

  it("with no expectedHeld the change behaves exactly as before", async () => {
    expect.hasAssertions();
    const app = wire();
    const cartId = await cartWith(app, 3);
    expect((await change(app, cartId, 1)).status).toBe(200);
    expect(await heldOf(app, cartId)).toBe(1);
  });

  it("a line that is gone is still the cart's own refusal (nothing to change)", async () => {
    expect.hasAssertions();
    const app = wire();
    const cartId = await cartWith(app, 0);
    const refused = await change(app, cartId, 2, 0);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "BUSINESS_RULE" });
  });
});
