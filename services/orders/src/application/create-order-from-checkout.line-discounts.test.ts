import { describe, expect, it } from "vitest";
import type { Order } from "../domain/order";
import type { OrderRepository } from "../domain/order-repository";
import { InMemoryOrderNumberAllocator } from "../infrastructure/in-memory-order-number-allocator";
import { InMemoryUnitOfWork } from "../infrastructure/in-memory-unit-of-work";
import { CreateOrderFromCheckout } from "./create-order-from-checkout.use-case";

async function created(a: number | undefined, b: number | undefined, discountMinor: number) {
  let saved: Order | undefined;
  const orders: Pick<OrderRepository, "save"> = {
    save: (order) => {
      saved = order;
      return Promise.resolve();
    },
  };
  let n = 0;
  const useCase = new CreateOrderFromCheckout({
    orders: orders as OrderRepository,
    unitOfWork: new InMemoryUnitOfWork(),
    idGenerator: { generate: () => `00000000-0000-7000-8000-${String(++n).padStart(12, "0")}` },
    clock: { now: () => new Date(0) },
    orderNumbers: new InMemoryOrderNumberAllocator(),
  });
  const item = (productId: string, discount: number | undefined) => ({
    productId,
    name: "Tee",
    unitPriceAmountMinor: 50_000,
    quantity: 1,
    ...(discount === undefined ? {} : { discountMinor: discount }),
  });
  const address = { line1: "1 Main St", city: "Cairo", postalCode: "", country: "EG" };
  const result = await useCase.execute({
    tenantId: "t1",
    checkoutRef: "checkout-1",
    customerRef: "customer-1",
    currency: "EGP",
    items: [item("p-1", a), item("p-2", b)],
    billingAddress: address,
    shippingAddress: address,
    totals: {
      subtotalMinor: 100_000,
      taxMinor: 0,
      shippingMinor: 0,
      discountMinor,
      totalMinor: 100_000 - discountMinor,
    },
  });
  if (!result.ok) throw new Error(result.error.message);
  return saved?.items.map((line) => line.discountMinor);
}

describe("CreateOrderFromCheckout — each line's own discount", () => {
  it("stores what each line was given when it adds up to the order's discount", async () => {
    expect(await created(1_000, 0, 1_000)).toEqual([1_000, 0]);
  });

  it.each<[string, number | undefined, number | undefined]>([
    ["the sum is wrong", 999, 0],
    ["only one line has it", 1_000, undefined],
  ])("still creates the order, recording none, when %s", async (_name, a, b) => {
    expect(await created(a, b, 1_000)).toEqual([undefined, undefined]);
  });
});
