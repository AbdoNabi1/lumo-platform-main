import { describe, expect, it } from "vitest";
import { Money, UniqueEntityId } from "@platform/domain";
import { rootEventContext } from "@platform/messaging";
import { Order } from "../domain/order";
import { OrderEvent } from "../domain/order-event";
import { OrderItem } from "../domain/order-item";
import { AddressSnapshot } from "../domain/value-objects/address-snapshot";
import { OrderNumber } from "../domain/value-objects/order-number";
import { ProductSnapshot } from "../domain/value-objects/product-snapshot";
import { OrderMapper } from "./order.mapper";
import { PrismaOrderRepository } from "./prisma-order-repository";

function must<T>(r: { ok: boolean; value?: T }): T {
  if (!r.ok || r.value === undefined) throw new Error("invalid fixture");
  return r.value;
}

function order(id: string, numberText: string, events: readonly string[]): Order {
  const item = OrderItem.create(
    UniqueEntityId.from(`item-${id}`),
    must(ProductSnapshot.create("p-1", "Toy", must(Money.create(500, "EGP")))),
    1,
  );
  return Order.reconstitute(
    UniqueEntityId.from(id),
    must(OrderNumber.create(numberText)),
    "customer-1",
    "EGP",
    [item],
    must(AddressSnapshot.create("1 Nile St", "Cairo", "11511", "EG")),
    events.map((type, index) =>
      OrderEvent.create(
        UniqueEntityId.from(`e-${id}-${index}`),
        type as never,
        new Date(index * 1000),
      ),
    ),
    1,
    { checkoutRef: "checkout-1" },
  );
}

const ID_1 = "00000000-0000-7000-8000-000000000001";
const ID_2 = "00000000-0000-7000-8000-000000000002";

/** The rows Prisma would return for these orders (built by the real mapper, so hydration is real). */
function rowsOf(...orders: Order[]) {
  const items = orders.flatMap((o) => OrderMapper.toItemRows(o, "tenant-a"));
  return orders.map((o) => ({
    ...OrderMapper.toOrderRow(o, "tenant-a"),
    items: items.filter((row) => row.orderId === o.id.toString()),
    events: OrderMapper.toEventRows(o, "tenant-a"),
  }));
}

function fakeTx(rows: readonly unknown[], orders: readonly Order[]) {
  const calls: { model: string; method: string; args: unknown }[] = [];
  const tx = {
    order: {
      findMany: async (args: unknown) => {
        calls.push({ model: "order", method: "findMany", args });
        return rows;
      },
    },
    orderRefundRequest: { findMany: async () => [] },
    orderShippingAddress: {
      findMany: async (args: unknown) => {
        calls.push({ model: "orderShippingAddress", method: "findMany", args });
        return orders.map((o) => OrderMapper.toAddressRow(o, "tenant-a"));
      },
    },
  };
  return { tx, calls };
}

function repository() {
  return new PrismaOrderRepository({
    prisma: {} as never,
    outbox: {} as never,
    context: rootEventContext({ generate: () => "ctx" }),
  });
}

describe("PrismaOrderRepository.findLiveByCheckoutRef (PR #29 review-2 finding 1)", () => {
  it("reads only this tenant's rows for the session, oldest first, in the caller's transaction", async () => {
    const live = order(ID_1, "1001", ["created"]);
    const { tx, calls } = fakeTx(rowsOf(live), [live]);

    await repository().findLiveByCheckoutRef("checkout-1", "tenant-a", tx);

    const read = calls.find((call) => call.model === "order");
    expect(read?.args).toMatchObject({
      where: { tenantId: "tenant-a", checkoutRef: "checkout-1" },
      orderBy: { id: "asc" },
    });
    const addresses = calls.find((call) => call.model === "orderShippingAddress");
    expect(addresses?.args).toMatchObject({ where: { tenantId: "tenant-a" } });
  });

  it("returns the live order, skipping a cancelled one (the stock-shortage undo)", async () => {
    const cancelled = order(ID_1, "1001", ["created", "cancelled"]);
    const live = order(ID_2, "1002", ["created"]);
    const { tx } = fakeTx(rowsOf(cancelled, live), [cancelled, live]);

    const found = await repository().findLiveByCheckoutRef("checkout-1", "tenant-a", tx);

    expect(found?.id.toString()).toBe(ID_2);
  });

  it("returns null when every order of the session is cancelled, and when there is none", async () => {
    const cancelled = order(ID_1, "1001", ["created", "cancelled"]);
    const onlyCancelled = fakeTx(rowsOf(cancelled), [cancelled]);
    expect(
      await repository().findLiveByCheckoutRef("checkout-1", "tenant-a", onlyCancelled.tx),
    ).toBeNull();

    const none = fakeTx([], []);
    expect(await repository().findLiveByCheckoutRef("checkout-9", "tenant-a", none.tx)).toBeNull();
    expect(none.calls.some((call) => call.model === "orderShippingAddress")).toBe(false);
  });
});
