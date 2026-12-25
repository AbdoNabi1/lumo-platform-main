import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireInventory } from "@platform/inventory";
import { wireOrders, type Order } from "@platform/orders";
import { OrderRefundRestock } from "./order-refund-restock";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const P1 = "00000000-0000-4000-8000-000000000c01";
const [V1, V2] = ["00000000-0000-4000-8000-000000000d01", "00000000-0000-4000-8000-000000000d02"];
const [CAIRO, GIZA] = [
  "00000000-0000-4000-8000-0000000000e1",
  "00000000-0000-4000-8000-0000000000e2",
];
const REFUND = "00000000-0000-4000-8000-000000000701";
const NOW = new Date("2026-12-25T10:00:00.000Z");

/** Real in-memory Orders and Inventory: two sizes of one shirt, 5 of each ordered. Only the pending dispatch is a stand-in. */
async function world(variants: readonly string[] = [V1, V2]) {
  const deps = {
    serializer: new InMemoryEventSerializer(),
    idGenerator: { generate: () => crypto.randomUUID() },
    clock: { now: () => NOW },
  };
  const [orders, inventory] = [wireOrders(deps), wireInventory(deps)];
  const placed = await orders.orders.place({
    tenantId: TENANT,
    customerRef: "customer-1",
    currency: "EGP",
    items: variants.map((variantRef) => ({
      productId: P1,
      name: "Shirt",
      unitPriceAmountMinor: 1_000,
      quantity: 5,
      variantRef,
      sku: "SKU",
      variantTitle: null,
    })),
    shippingAddress: { line1: "1 Main", city: "Cairo", postalCode: "11511", country: "EG" },
  });
  const { orderId } = placed.body as { readonly orderId: string };
  const order = (await orders.orderRepository.findById(orderId, TENANT)) as Order;
  const lineOf = (variant: string) =>
    order.items.find((item) => item.snapshot.variantRef === variant)?.id.toString() ?? "";

  const rowOf = async (variant: string, warehouseId: string) =>
    (await inventory.inventoryItemRepository.findByProduct(P1, TENANT)).find(
      (row) => row.variantRef === variant && row.warehouseId.value === warehouseId,
    );
  /** `quantity` units of the size left this warehouse for the order. */
  const shipped = async (variant: string, warehouseId: string, quantity: number) => {
    await inventory.inventory.receive({
      tenantId: TENANT,
      productId: P1,
      warehouseId,
      variantId: variant,
      quantity: 10,
    });
    const itemId = (await rowOf(variant, warehouseId))?.id.toString() ?? "";
    await inventory.tenantUnitOfWork.run(TENANT, (tx) =>
      inventory.adjustmentLog.claimOrderShipment(
        {
          id: crypto.randomUUID(),
          tenantId: TENANT,
          itemId,
          productRef: P1,
          variantRef: variant,
          warehouseId,
          kind: "order_shipment",
          reason: "correction",
          delta: -quantity,
          onHandAfter: 10,
          reservedAfter: 0,
          actorId: null,
          note: null,
          orderRef: orderId,
          fulfillmentOrderId: crypto.randomUUID(),
        },
        TENANT,
        tx,
      ),
    );
    return itemId;
  };

  const pending = new Set<string>();
  const restock = new OrderRefundRestock({
    restock: inventory.restockReturnedItems,
    aliases: { aliasesOf: (_tenant, id) => Promise.resolve([id]) },
    warehouseNames: {
      namesOf: (_tenant, ids) =>
        Promise.resolve(new Map(ids.map((id) => [id, id === CAIRO ? "Cairo" : null]))),
    },
    shipments: {
      pendingFor: ({ lines }) =>
        Promise.resolve({
          pending: [],
          byLine: new Map(
            lines.map((line) => [
              line.orderItemRef,
              pending.has(line.orderItemRef) ? [{ id: "f-1", dispatchedAt: NOW }] : [],
            ]),
          ),
        }),
    },
  });
  const run = <T>(work: (tx: unknown) => Promise<T>) =>
    inventory.tenantUnitOfWork.run(TENANT, work);
  const options = async (...variants: string[]) => {
    const found = await run((tx) => restock.optionsFor(TENANT, order, variants.map(lineOf), tx));
    return variants.map((variant) => found.get(lineOf(variant)));
  };
  type Ask = readonly [variant: string, quantity: number, itemId: string];
  const place = (...asked: readonly Ask[]) =>
    run((tx) =>
      restock.place(
        TENANT,
        order,
        { id: REFUND, actorId: "staff-1" },
        asked.map(([variant, quantity, itemId]) => ({
          orderItemId: lineOf(variant),
          quantity,
          itemId,
        })),
        tx,
      ),
    );
  const putBack = (...asked: readonly Ask[]) =>
    run((tx) =>
      restock.putBack(
        TENANT,
        order,
        { id: REFUND, actorId: "staff-1" },
        asked.map(([variant, quantity, itemId]) => ({
          orderItemId: lineOf(variant),
          quantity,
          itemId,
        })),
        tx,
      ),
    );
  const onHand = async (variant: string, warehouseId: string) =>
    (await rowOf(variant, warehouseId))?.stockLevel.onHand;
  return {
    shipped,
    pending,
    options,
    place,
    putBack,
    onHand,
    lineOf,
    orderId,
    inventory,
    order,
    restock,
    run,
  };
}

describe("where a line can go back", () => {
  it("one warehouse is ready, two are a choice, none has nothing to give back", async () => {
    const w = await world();
    expect(await w.options(V1)).toEqual([{ state: "untracked", candidates: [] }]);
    const cairo = await w.shipped(V1, CAIRO, 2);
    expect(await w.options(V1)).toEqual([
      {
        state: "ready",
        candidates: [{ itemId: cairo, warehouseId: CAIRO, warehouseName: "Cairo", remaining: 2 }],
      },
    ]);
    await w.shipped(V1, GIZA, 1);
    const [choice, other] = await w.options(V1, V2);
    expect([choice?.state, choice?.candidates.length, other?.state]).toEqual([
      "choose",
      2,
      "untracked",
    ]);
  });

  it("everything already given back needs a person; a parcel not yet counted has to wait", async () => {
    const w = await world();
    const cairo = await w.shipped(V1, CAIRO, 2);
    await w.putBack([V1, 2, cairo]);
    expect(await w.options(V1)).toEqual([{ state: "review", candidates: [] }]);
    w.pending.add(w.lineOf(V1));
    expect(await w.options(V1)).toEqual([{ state: "pending", candidates: [] }]);
  });

  it("asks nothing for no lines", async () => {
    const w = await world();
    expect(await w.options()).toEqual([]);
  });
});

describe("checking a choice before the money moves", () => {
  it("answers where each line goes, and changes no stock", async () => {
    const w = await world();
    const cairo = await w.shipped(V1, CAIRO, 2);
    const giza = await w.shipped(V2, GIZA, 1);
    expect(await w.place([V1, 2, cairo], [V2, 1, giza])).toEqual(
      new Map([
        [w.lineOf(V1), { itemId: cairo, warehouseId: CAIRO }],
        [w.lineOf(V2), { itemId: giza, warehouseId: GIZA }],
      ]),
    );
    expect([await w.onHand(V1, CAIRO), await w.onHand(V2, GIZA)]).toEqual([10, 10]);
  });

  it("refuses the whole choice when one line cannot go there", async () => {
    const w = await world();
    const cairo = await w.shipped(V1, CAIRO, 2);
    const giza = await w.shipped(V2, GIZA, 1);
    expect(await w.place([V1, 1, cairo], [V2, 1, cairo])).toBeNull();
    w.pending.add(w.lineOf(V2));
    expect(await w.place([V1, 1, cairo], [V2, 1, giza])).toBeNull();
  });

  it("two lines of one size share what left the shelf: a line left with nothing refuses the choice", async () => {
    const w = await world([V1, V1]);
    const itemId = await w.shipped(V1, CAIRO, 1);
    const ids = w.order.items.map((item) => item.id.toString());
    expect(ids).toHaveLength(2);
    const place = (lines: readonly string[]) =>
      w.run((tx) =>
        w.restock.place(
          TENANT,
          w.order,
          { id: REFUND, actorId: "staff-1" },
          lines.map((orderItemId) => ({ orderItemId, quantity: 1, itemId })),
          tx,
        ),
      );
    expect((await place(ids.slice(0, 1)))?.size).toBe(1);
    expect(await place(ids)).toBeNull();
  });
});

describe("putting the units back", () => {
  it("raises the shelf they left from and says how many went back", async () => {
    const w = await world();
    const cairo = await w.shipped(V1, CAIRO, 2);
    expect(await w.putBack([V1, 2, cairo])).toEqual(new Map([[w.lineOf(V1), 2]]));
    expect(await w.onHand(V1, CAIRO)).toBe(12);
    const ledger = await w.inventory.adjustmentLog.findOrderLedger(TENANT, [w.orderId], {});
    expect(ledger.find((row) => row.kind === "order_refund")).toMatchObject({
      delta: 2,
      refundRequestId: REFUND,
      actorId: "staff-1",
    });
  });

  it("a line the stock can no longer take is left out, and the others still go back", async () => {
    const w = await world();
    const cairo = await w.shipped(V1, CAIRO, 2);
    const back = await w.putBack([V2, 1, cairo], [V1, 1, cairo]);
    expect(back).toEqual(
      new Map([
        [w.lineOf(V2), 0],
        [w.lineOf(V1), 1],
      ]),
    );
    expect(await w.onHand(V1, CAIRO)).toBe(11);
  });

  it("never more than left that shelf", async () => {
    const w = await world();
    const cairo = await w.shipped(V1, CAIRO, 1);
    expect(await w.putBack([V1, 3, cairo])).toEqual(new Map([[w.lineOf(V1), 1]]));
    expect(await w.onHand(V1, CAIRO)).toBe(11);
  });
});
