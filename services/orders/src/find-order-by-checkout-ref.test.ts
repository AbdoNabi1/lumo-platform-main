import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireOrders } from "./composition";

function sequentialIds(): IdGenerator {
  let counter = 0;
  return { generate: () => `id-${(counter += 1)}` };
}

const clock: Clock = { now: () => new Date("2026-06-30T00:00:00.000Z") };
const address = { line1: "1 Main St", city: "Town", postalCode: "12345", country: "US" };

function wire() {
  return wireOrders({
    serializer: new InMemoryEventSerializer(),
    idGenerator: sequentialIds(),
    clock,
  });
}

function createFor(app: ReturnType<typeof wire>, tenantId: string, checkoutRef: string) {
  return app.orders.createFromCheckout({
    tenantId,
    checkoutRef,
    customerRef: "customer-1",
    currency: "USD",
    items: [{ productId: "product-1", name: "Toy Wagon", unitPriceAmountMinor: 1500, quantity: 1 }],
    billingAddress: address,
    shippingAddress: address,
    totals: {
      subtotalMinor: 1500,
      taxMinor: 0,
      shippingMinor: 0,
      discountMinor: 0,
      totalMinor: 1500,
    },
  });
}

describe("OrderController.findByCheckoutRef (PR #29 review-2 finding 1: one order per checkout session)", () => {
  it("returns the order placed for the checkout session, with its customer", async () => {
    const app = wire();
    const created = await createFor(app, "tenant-a", "checkout-1");
    const { orderId, orderNumber } = created.body as { orderId: string; orderNumber: string };

    const found = await app.orders.findByCheckoutRef({
      tenantId: "tenant-a",
      checkoutRef: "checkout-1",
    });

    expect(found.status).toBe(200);
    expect(found.body).toEqual({
      orderId,
      orderNumber,
      customerRef: "customer-1",
      status: "created",
    });
  });

  it("answers 404 when the session has no order, and never returns another session's order", async () => {
    const app = wire();
    await createFor(app, "tenant-a", "checkout-1");

    const other = await app.orders.findByCheckoutRef({
      tenantId: "tenant-a",
      checkoutRef: "checkout-2",
    });

    expect(other.status).toBe(404);
  });

  it("is tenant-scoped: another shop's order for the same session id is invisible", async () => {
    const app = wire();
    await createFor(app, "tenant-a", "checkout-1");

    const found = await app.orders.findByCheckoutRef({
      tenantId: "tenant-b",
      checkoutRef: "checkout-1",
    });

    expect(found.status).toBe(404);
  });

  it("does not count a cancelled order (the stock-shortage undo): the session may place a new one", async () => {
    const app = wire();
    const created = await createFor(app, "tenant-a", "checkout-1");
    const orderId = (created.body as { orderId: string }).orderId;
    const cancelled = await app.orders.advance({
      tenantId: "tenant-a",
      orderId,
      toStatus: "cancelled",
    });
    expect(cancelled.status).toBe(200);

    const none = await app.orders.findByCheckoutRef({
      tenantId: "tenant-a",
      checkoutRef: "checkout-1",
    });
    expect(none.status).toBe(404);

    const replacement = await createFor(app, "tenant-a", "checkout-1");
    const found = await app.orders.findByCheckoutRef({
      tenantId: "tenant-a",
      checkoutRef: "checkout-1",
    });
    expect(found.status).toBe(200);
    expect((found.body as { orderId: string }).orderId).toBe(
      (replacement.body as { orderId: string }).orderId,
    );
  });

  it("with two live orders (data from before the guard) returns the oldest, deterministically", async () => {
    const app = wire();
    const first = await createFor(app, "tenant-a", "checkout-1");
    await createFor(app, "tenant-a", "checkout-1");

    const found = await app.orders.findByCheckoutRef({
      tenantId: "tenant-a",
      checkoutRef: "checkout-1",
    });

    expect((found.body as { orderId: string }).orderId).toBe(
      (first.body as { orderId: string }).orderId,
    );
  });
});
