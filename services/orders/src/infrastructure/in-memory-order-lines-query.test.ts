import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { GetOrderLinesByIds } from "../application/get-order-lines-by-ids.use-case";
import { placeOrderWithLines } from "../testing/order-lines-fixture";
import {
  InMemoryOrderRepository,
  type InMemoryOrderRepositoryDeps,
} from "./in-memory-order-repository";
import { OrderEventTranslator } from "./order-event-translator";

beforeEach(() => {
  expect.hasAssertions();
});

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

function repository(
  refundedUnitsFor?: InMemoryOrderRepositoryDeps["refundedUnitsFor"],
): InMemoryOrderRepository {
  return new InMemoryOrderRepository({
    ...(refundedUnitsFor === undefined ? {} : { refundedUnitsFor }),
    outbox: new OutboxWriter({
      store: new InMemoryOutboxStore(),
      translator: new OrderEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock: { now: () => new Date("2026-12-13T00:00:00.000Z") },
      producer: "orders",
    }),
    context: rootEventContext({ generate: () => "evt" }),
  });
}

describe("InMemoryOrderRepository.linesOfOrders / GetOrderLinesByIds (wave 3b-1b-2)", () => {
  it("answers the lines of each requested order of the tenant, in one read", async () => {
    const orders = repository();
    await orders.save(
      placeOrderWithLines(
        id(1),
        "ORD-1",
        [
          { id: id(11), productRef: "product-1", quantity: 5, variantRef: "variant-1" },
          { id: id(12), productRef: "product-2", quantity: 2 },
        ],
        id(91),
      ),
      "tenant-a",
    );
    await orders.save(
      placeOrderWithLines(
        id(2),
        "ORD-2",
        [{ id: id(21), productRef: "product-1", quantity: 1 }],
        id(92),
      ),
      "tenant-a",
    );

    const found = await orders.linesOfOrders([id(1), id(2), id(1)], "tenant-a");

    expect(found.get(id(1))).toEqual([
      { orderItemRef: id(11), productRef: "product-1", variantRef: "variant-1", quantity: 5 },
      { orderItemRef: id(12), productRef: "product-2", variantRef: null, quantity: 2 },
    ]);
    expect(found.get(id(2))).toEqual([
      { orderItemRef: id(21), productRef: "product-1", variantRef: null, quantity: 1 },
    ]);
  });

  it("never returns another tenant's order or an unknown id (absent, not empty)", async () => {
    const orders = repository();
    await orders.save(
      placeOrderWithLines(
        id(1),
        "ORD-1",
        [{ id: id(11), productRef: "product-1", quantity: 5 }],
        id(91),
      ),
      "tenant-a",
    );

    const asB = await orders.linesOfOrders([id(1), id(9)], "tenant-b");
    const asA = await orders.linesOfOrders([id(9)], "tenant-a");

    expect(asB.size).toBe(0);
    expect(asA.size).toBe(0);
    expect((await orders.linesOfOrders([], "tenant-a")).size).toBe(0);
  });

  it("every read is net of refunded units; an order with none left answers with no lines, not absent", async () => {
    const taken = new Map([[id(11), { unfulfilled: 5, fulfilled: 0 }]]);
    const orders = repository((tenantId, orderId) =>
      tenantId === "tenant-a" && orderId === id(1) ? taken : new Map(),
    );
    const save = (tenantId: string, n: number) =>
      orders.save(
        placeOrderWithLines(
          id(n),
          `ORD-${n}`,
          [{ id: id(11), productRef: "product-1", quantity: 5 }],
          id(90 + n),
        ),
        tenantId,
      );
    await save("tenant-a", 1);
    await save("tenant-a", 2);
    await save("tenant-b", 1);

    const lines = await orders.linesOfOrders([id(1), id(2)], "tenant-a");
    expect(lines.get(id(1))).toEqual([]);
    expect(lines.get(id(2))).toHaveLength(1);
    const net = async (tenantId: string, n: number) =>
      (await orders.findById(id(n), tenantId))?.items[0]?.netQuantity;
    expect([await net("tenant-a", 1), await net("tenant-a", 2), await net("tenant-b", 1)]).toEqual([
      0, 5, 5,
    ]);
    expect(
      (await orders.list({}, "tenant-a")).items.map((order) => order.items[0]?.netQuantity),
    ).toEqual([5, 0]);

    taken.clear();
    expect(await net("tenant-a", 1)).toBe(5);
  });

  it("the use case answers 200-style ok with the map and lets a failed read reject", async () => {
    const orders = repository();
    await orders.save(
      placeOrderWithLines(
        id(1),
        "ORD-1",
        [{ id: id(11), productRef: "product-1", quantity: 5 }],
        id(91),
      ),
      "tenant-a",
    );

    const result = await new GetOrderLinesByIds({ orders }).execute({
      tenantId: "tenant-a",
      orderIds: [id(1)],
    });
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.get(id(1))).toHaveLength(1);

    const failing = { linesOfOrders: () => Promise.reject(new Error("db down")) };
    await expect(
      new GetOrderLinesByIds({ orders: failing }).execute({
        tenantId: "tenant-a",
        orderIds: [id(1)],
      }),
    ).rejects.toThrow("db down");
  });
});
