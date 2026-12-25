import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { FulfillmentOrder } from "@platform/fulfillment";
import { wireInventory } from "@platform/inventory";
import { wireOrders, type OrderRefundRequestLine } from "@platform/orders";
import { OrderRefundRestock } from "./order-refund-restock";
import { OrderRefundSettlement, type RefundFact } from "./order-refund-settlement";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const P1 = "00000000-0000-4000-8000-000000000c01";
const V1 = "00000000-0000-4000-8000-000000000d01";
const V2 = "00000000-0000-4000-8000-000000000d02";
const WH = "00000000-0000-4000-8000-0000000000e1";
const NOW = new Date("2026-12-24T10:00:00.000Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1_000);

interface Line {
  readonly variantRef: string;
  readonly ordered: number;
  readonly held: number;
}
interface Shipment {
  readonly line: number;
  readonly quantity: number;
  /** The stock ledger has it: the units left the count. */
  readonly committed: boolean;
}

/** Real in-memory Orders and Inventory; only the fulfilments and their ledger rows are stand-ins. */
async function world(lines: readonly Line[], shipments: readonly Shipment[] = []) {
  const deps = {
    serializer: new InMemoryEventSerializer(),
    idGenerator: { generate: () => crypto.randomUUID() },
    clock: { now: () => NOW },
  };
  const [orders, inventory] = [wireOrders(deps), wireInventory(deps)];
  const place = () =>
    orders.orders.place({
      tenantId: TENANT,
      customerRef: "customer-1",
      currency: "EGP",
      items: lines.map((line) => ({
        productId: P1,
        name: "Shirt",
        unitPriceAmountMinor: 1_000,
        quantity: line.ordered,
        variantRef: line.variantRef,
        sku: "SKU",
        variantTitle: null,
      })),
      shippingAddress: { line1: "1 Main", city: "Cairo", postalCode: "11511", country: "EG" },
    });
  const placed = await place();
  expect(placed.status).toBe(201);
  const elsewhere = (await place()).body as { readonly orderId: string };
  const { orderId } = placed.body as { readonly orderId: string };
  const order = await orders.orderRepository.findById(orderId, TENANT);
  const lineIds = (order?.items ?? []).map((item) => item.id.toString());

  for (const { variantRef, held } of lines) {
    const row = { tenantId: TENANT, productId: P1, warehouseId: WH, variantId: variantRef };
    await inventory.inventory.receive({ ...row, quantity: 10 });
    if (held === 0) continue;
    const reserved = await inventory.inventory.reserve({
      ...row,
      quantity: held,
      reference: orderId,
    });
    expect(reserved.status).toBe(201);
  }

  const stockRows = await inventory.inventoryItemRepository.findByProduct(P1, TENANT);
  const itemIds = lines.map(
    (line) => stockRows.find((row) => row.variantRef === line.variantRef)?.id.toString() ?? "",
  );
  for (const [index, { line, quantity, committed }] of shipments.entries()) {
    if (!committed) continue;
    await inventory.adjustmentLog.claimOrderShipment(
      {
        id: crypto.randomUUID(),
        tenantId: TENANT,
        itemId: itemIds[line] ?? "",
        productRef: P1,
        variantRef: lines[line]?.variantRef ?? null,
        warehouseId: WH,
        kind: "order_shipment",
        reason: "correction",
        delta: -quantity,
        onHandAfter: 10,
        reservedAfter: 0,
        actorId: null,
        note: null,
        orderRef: orderId,
        fulfillmentOrderId: `00000000-0000-4000-8000-00000000090${String(index)}`,
      },
      TENANT,
      undefined,
    );
  }
  const calls: string[] = [];
  const settlement = new OrderRefundSettlement({
    requests: orders.refundRequestRepository,
    orders: orders.orderRepository,
    fulfilments: {
      findAllByOrderRef: () =>
        Promise.resolve(
          shipments.map(
            ({ line, quantity }, index) =>
              ({
                id: { toString: () => `f-${String(index)}` },
                status: { value: "shipment_dispatched" },
                dispatchedAt: ago(60),
                items: [
                  {
                    productRef: { value: P1 },
                    variantRef: lines[line]?.variantRef,
                    orderItemRef: lineIds[line],
                    quantity,
                  },
                ],
              }) as unknown as FulfillmentOrder,
          ),
        ),
    },
    ledger: {
      findOrderShipments: (id) =>
        Promise.resolve(shipments[Number(id.slice(2))]?.committed === true ? [{}] : []),
    },
    release: {
      executeIn: (input, tx) => {
        calls.push("release");
        return inventory.releaseOrderUnits.executeIn(input, tx);
      },
    },
    restock: new OrderRefundRestock({
      restock: {
        snapshotIn: () => Promise.reject(new Error("a paid refund is not a preview")),
        previewIn: () => Promise.reject(new Error("a paid refund is not a preview")),
        executeIn: (input, tx) => {
          calls.push("restock");
          return inventory.restockReturnedItems.executeIn(input, tx);
        },
      },
      shipments: { pendingFor: () => Promise.reject(new Error("decided before paying")) },
      aliases: { aliasesOf: (_tenant, id) => Promise.resolve([id]) },
      warehouseNames: { namesOf: () => Promise.reject(new Error("nobody reads names here")) },
    }),
    lockOrder: async (_tx, tenantId, id) => {
      calls.push("lock");
      const found = await orders.orderRepository.findById(id, tenantId);
      return { exists: found !== null, open: found !== null };
    },
  });
  const run = <T>(work: (tx: unknown) => Promise<T>) =>
    inventory.tenantUnitOfWork.run(TENANT, work);

  let made = 0;
  const ask = async (
    asked: readonly (readonly [
      line: number,
      from: OrderRefundRequestLine["from"],
      units: number,
      back?: "back",
    ])[],
    createdAt = ago(300),
  ) => {
    const id = `00000000-0000-4000-8000-00000000010${String((made += 1))}`;
    const refundKey = `${orderId}:order-refund:${id}`;
    const stored = await run((tx) =>
      orders.refundRequestRepository.insertIfAbsent(
        {
          id,
          orderId,
          refundKey,
          state: "open",
          amountMinor: 1_000,
          shippingMinor: 0,
          currency: "EGP",
          reason: null,
          notifyCustomer: true,
          actorId: "staff-1",
          createdAt,
          settledAt: null,
          lines: asked.map(([line, from, quantity, back]) => ({
            orderItemId: lineIds[line] ?? "",
            from,
            quantity,
            amountMinor: 0,
            ...(back === undefined
              ? {}
              : { restock: { itemId: itemIds[line] ?? "", warehouseId: WH, quantity: null } }),
          })),
        },
        TENANT,
        tx,
      ),
    );
    expect(stored).toBe(true);
    return refundKey;
  };
  const settle = (refundKey: string, to: "done" | "void", of = orderId) =>
    run((tx) => settlement.settle({ tenantId: TENANT, orderId: of, refundKey, to, at: NOW }, tx));
  const reconcile = (refunds: readonly RefundFact[]) =>
    run((tx) => settlement.reconcile({ tenantId: TENANT, orderId, refunds, now: NOW }, tx));
  const states = async () =>
    (await orders.refundRequestRepository.listByOrder(orderId, TENANT)).map(({ state }) => state);
  /** Units still held for the order, per variant, in the order of `lines`. */
  const held = async () => {
    const rows = await inventory.inventoryItemRepository.findByProduct(P1, TENANT);
    return lines.map(
      (line) => rows.find((row) => row.variantRef === line.variantRef)?.stockLevel.reserved,
    );
  };
  const onHand = async () => {
    const rows = await inventory.inventoryItemRepository.findByProduct(P1, TENANT);
    return itemIds.map((id) => rows.find((row) => row.id.toString() === id)?.stockLevel.onHand);
  };
  /** What each line that was to go back says, in the order asked. */
  const wentBack = async () =>
    (await orders.refundRequestRepository.listByOrder(orderId, TENANT)).flatMap(({ lines: of }) =>
      of.flatMap((line) => (line.restock === undefined ? [] : [line.restock.quantity])),
    );
  return {
    ask,
    settle,
    reconcile,
    states,
    held,
    onHand,
    wentBack,
    calls,
    otherOrderId: elsewhere.orderId,
  };
}

describe("OrderRefundSettlement.settle", () => {
  it("a paid refund puts its unshipped units back on sale, once, under the order lock", async () => {
    const w = await world([{ variantRef: V1, ordered: 3, held: 3 }]);
    const key = await w.ask([[0, "unfulfilled", 2]]);
    expect(await w.settle(key, "done")).toEqual({ settled: true, releasedUnits: 2 });
    expect(w.calls).toEqual(["lock", "release"]);
    expect(await w.settle(key, "done")).toEqual({ settled: false, reason: "unchanged" });
    expect([await w.held(), await w.states()]).toEqual([[1], ["done"]]);
  });

  it("an unpaid refund frees nothing; when it turns out paid after all, its units are freed", async () => {
    const w = await world([{ variantRef: V1, ordered: 3, held: 3 }]);
    const key = await w.ask([[0, "unfulfilled", 2]]);
    expect(await w.settle(key, "void")).toEqual({ settled: true, releasedUnits: 0 });
    expect([await w.held(), w.calls]).toEqual([[3], ["lock"]]);
    expect(await w.settle(key, "done")).toEqual({ settled: true, releasedUnits: 2 });
    expect(await w.settle(key, "void")).toEqual({ settled: false, reason: "unchanged" });
    expect([await w.held(), await w.states()]).toEqual([[1], ["done"]]);
  });

  it("units already with the customer, or money alone, change no stock", async () => {
    const w = await world(
      [{ variantRef: V1, ordered: 3, held: 1 }],
      [{ line: 0, quantity: 2, committed: true }],
    );
    const shipped = await w.ask([[0, "fulfilled", 2]]);
    const money = await w.ask([]);
    expect(await w.settle(shipped, "done")).toEqual({ settled: true, releasedUnits: 0 });
    expect(await w.settle(money, "done")).toEqual({ settled: true, releasedUnits: 0 });
    expect([await w.held(), w.calls.includes("release")]).toEqual([[1], false]);
  });

  it.each([
    ["left the stock count: the last held unit is spare", true, 1, 1],
    ["dispatched but not yet counted: the held units are still theirs", false, 2, 0],
  ])("two of three units %s", async (_name, committed, held, released) => {
    const w = await world(
      [{ variantRef: V1, ordered: 3, held }],
      [{ line: 0, quantity: 2, committed }],
    );
    const key = await w.ask([[0, "unfulfilled", 1]]);
    expect(await w.settle(key, "done")).toEqual({ settled: true, releasedUnits: released });
    expect(await w.held()).toEqual([held - released]);
  });

  it("another line's units, and another refund still open, keep what they hold", async () => {
    const w = await world([
      { variantRef: V1, ordered: 3, held: 3 },
      { variantRef: V2, ordered: 2, held: 2 },
    ]);
    const first = await w.ask([[0, "unfulfilled", 1]]);
    await w.ask([[0, "unfulfilled", 1]]);
    expect(await w.settle(first, "done")).toEqual({ settled: true, releasedUnits: 1 });
    expect([await w.held(), await w.states()]).toEqual([
      [2, 2],
      ["done", "open"],
    ]);
  });

  it("a refund without a request, or of another order, changes nothing", async () => {
    const w = await world([{ variantRef: V1, ordered: 1, held: 1 }]);
    const key = await w.ask([[0, "unfulfilled", 1]]);
    expect(await w.settle("return-1:refund", "done")).toEqual({
      settled: false,
      reason: "no_request",
    });
    expect(await w.settle(key, "done", w.otherOrderId)).toEqual({
      settled: false,
      reason: "no_request",
    });
    expect(await w.settle(key, "done", "00000000-0000-4000-8000-0000000000ff")).toEqual({
      settled: false,
      reason: "order_not_found",
    });
    expect([await w.held(), await w.states()]).toEqual([[1], ["open"]]);
  });
});

describe("OrderRefundSettlement - units the customer sends back", () => {
  const shippedTwo = () =>
    world([{ variantRef: V1, ordered: 3, held: 1 }], [{ line: 0, quantity: 2, committed: true }]);

  it("go back once the refund is paid, once, after the unshipped ones are freed", async () => {
    const w = await shippedTwo();
    const key = await w.ask([
      [0, "unfulfilled", 1],
      [0, "fulfilled", 2, "back"],
    ]);
    expect(await w.settle(key, "done")).toEqual({
      settled: true,
      releasedUnits: 1,
      restockedUnits: 2,
    });
    expect(w.calls).toEqual(["lock", "release", "restock"]);
    expect([await w.held(), await w.onHand(), await w.wentBack()]).toEqual([[0], [12], [2]]);
    expect(await w.settle(key, "done")).toEqual({ settled: false, reason: "unchanged" });
    expect(await w.onHand()).toEqual([12]);
  });

  it("stay out while the refund is unpaid, and go back when it turns out paid", async () => {
    const w = await shippedTwo();
    const key = await w.ask([[0, "fulfilled", 1, "back"]]);
    await w.settle(key, "void");
    expect([await w.onHand(), await w.wentBack()]).toEqual([[10], [null]]);
    await w.settle(key, "done");
    expect([await w.onHand(), await w.wentBack()]).toEqual([[11], [1]]);
  });

  it("a stock that cannot take them never holds back the paid refund: 0 went back", async () => {
    const w = await world([{ variantRef: V1, ordered: 2, held: 0 }]);
    const key = await w.ask([[0, "fulfilled", 1, "back"]]);
    expect(await w.settle(key, "done")).toEqual({
      settled: true,
      releasedUnits: 0,
      restockedUnits: 0,
    });
    expect([await w.states(), await w.onHand(), await w.wentBack()]).toEqual([["done"], [10], [0]]);
  });
});

describe("OrderRefundSettlement.reconcile", () => {
  const cases: readonly (readonly [string, Omit<RefundFact, "idempotencyKey"> | null, string])[] = [
    ["paid", { status: "completed", occurredAt: ago(300), sentAt: ago(300) }, "done"],
    ["failed", { status: "failed", occurredAt: ago(300), sentAt: ago(300) }, "void"],
    ["sent, not confirmed", { status: "pending", occurredAt: ago(900), sentAt: ago(900) }, "open"],
    ["never sent and too old", { status: "pending", occurredAt: ago(61), sentAt: null }, "void"],
    ["about to be sent", { status: "pending", occurredAt: ago(59), sentAt: null }, "open"],
    ["unknown to Payments", null, "void"],
  ];
  it.each(cases)("a refund that is %s", async (_name, fact, state) => {
    const w = await world([{ variantRef: V1, ordered: 2, held: 2 }]);
    const idempotencyKey = await w.ask([[0, "unfulfilled", 1]]);
    const other: RefundFact = {
      idempotencyKey: "someone-else",
      status: "completed",
      occurredAt: ago(1),
    };
    const result = await w.reconcile(
      fact === null ? [other] : [other, { ...fact, idempotencyKey }],
    );
    expect(result).toEqual({ settled: state === "open" ? 0 : 1 });
    expect([await w.states(), await w.held()]).toEqual([[state], [state === "done" ? 1 : 2]]);
    expect(w.calls[0]).toBe("lock");
  });

  it("leaves a request alone while its refund may still be on its way", async () => {
    const w = await world([{ variantRef: V1, ordered: 2, held: 2 }]);
    await w.ask([[0, "unfulfilled", 1]], ago(59));
    expect(await w.reconcile([])).toEqual({ settled: 0 });
    expect(await w.states()).toEqual(["open"]);
  });

  it("a refund thought unpaid that Payments now lists as paid is closed as paid", async () => {
    const w = await world([{ variantRef: V1, ordered: 2, held: 2 }]);
    const idempotencyKey = await w.ask([[0, "unfulfilled", 1]]);
    await w.settle(idempotencyKey, "void");
    const paid: RefundFact = { idempotencyKey, status: "completed", occurredAt: ago(30) };
    expect(await w.reconcile([paid])).toEqual({ settled: 1 });
    expect([await w.states(), await w.held()]).toEqual([["done"], [1]]);
  });

  it("does not reopen a settled request", async () => {
    const w = await world([{ variantRef: V1, ordered: 2, held: 2 }]);
    const key = await w.ask([[0, "unfulfilled", 1]]);
    await w.settle(key, "done");
    expect(await w.reconcile([])).toEqual({ settled: 0 });
    expect([await w.states(), await w.held()]).toEqual([["done"], [1]]);
  });
});
