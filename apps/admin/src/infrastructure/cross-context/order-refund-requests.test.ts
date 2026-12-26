import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { FulfillmentOrder } from "@platform/fulfillment";
import { wireOrders, type RefundLineSource } from "@platform/orders";
import type { ReturnRequest, UnreadableReturn } from "@platform/returns";
import { OrderRefundRequests, type NewRefundRequest } from "./order-refund-requests";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const P1 = "00000000-0000-4000-8000-000000000c01";
const P2 = "00000000-0000-4000-8000-000000000c02";
const NOW = new Date("2026-12-24T10:00:00.000Z");
const SHELF = "00000000-0000-4000-8000-000000000f01";
const attempt = (n: number) => `00000000-0000-4000-8000-00000000020${String(n)}`;

interface Units {
  readonly line: number;
  readonly quantity: number;
  readonly status: string;
}

/**
 * Real in-memory Orders: 3 shirts at 10.00 and 1 cap at 5.00. Shipping 6.00 less 1.00. 3.50 off, and 4.40 tax on
 * top. The shirts come to 30.77, which three units cannot share evenly.
 */
async function world(
  over: { readonly discounts?: readonly number[]; readonly taxMinor?: number } = {},
) {
  const taxMinor = over.taxMinor ?? 440;
  const discountOf = (line: number) =>
    over.discounts === undefined ? {} : { discountMinor: over.discounts[line] ?? 0 };
  const wired = wireOrders({
    serializer: new InMemoryEventSerializer(),
    idGenerator: { generate: () => crypto.randomUUID() },
    clock: { now: () => NOW },
  });
  const address = { line1: "1 Main", city: "Cairo", postalCode: "11511", country: "EG" };
  const created = await wired.orders.createFromCheckout({
    tenantId: TENANT,
    checkoutRef: "00000000-0000-4000-8000-0000000000c9",
    customerRef: "customer-1",
    currency: "EGP",
    items: [
      { productId: P1, name: "Shirt", unitPriceAmountMinor: 1_000, quantity: 3, ...discountOf(0) },
      { productId: P2, name: "Cap", unitPriceAmountMinor: 500, quantity: 1, ...discountOf(1) },
    ],
    billingAddress: address,
    shippingAddress: address,
    totals: {
      subtotalMinor: 3_500,
      discountMinor: 350,
      taxMinor,
      taxIncluded: false,
      shippingMinor: 600,
      shippingDiscountMinor: 100,
      totalMinor: 3_650 + taxMinor,
    },
  });
  expect(created.status).toBe(201);
  const { orderId } = created.body as { readonly orderId: string };
  const items = (await wired.orderRepository.findById(orderId, TENANT))?.items ?? [];
  const ids = [P1, P2].map(
    (product) => items.find((item) => item.snapshot.productId === product)?.id.toString() ?? "",
  );
  const product = (line: number) => ({ value: line === 0 ? P1 : P2 });

  const facts: {
    fulfilments: Units[];
    returns: Units[];
    unreadable: UnreadableReturn[];
    reconcileFirst: string[];
    /** The stock row that can take shirts back; `null`: none can. */
    shelf: string | null;
  } = { fulfilments: [], returns: [], unreadable: [], reconcileFirst: [], shelf: SHELF };
  const refunds = new OrderRefundRequests({
    settlement: {
      reconcile: () => {
        facts.reconcileFirst.push("reconcile");
        return Promise.resolve({ settled: 0 });
      },
    },
    requests: wired.refundRequestRepository,
    restock: {
      optionsFor: (_tenant, _order, lineIds) =>
        Promise.resolve(
          new Map(
            lineIds.map((id) => [
              id,
              facts.shelf === null
                ? ({ state: "review", candidates: [] } as const)
                : ({
                    state: "ready",
                    candidates: [
                      {
                        itemId: facts.shelf,
                        warehouseId: "wh-1",
                        warehouseName: "Cairo",
                        remaining: 3,
                      },
                    ],
                  } as const),
            ]),
          ),
        ),
      place: (_tenant, _order, _request, asked) =>
        Promise.resolve(
          asked.every((line) => line.itemId === facts.shelf)
            ? new Map(
                asked.map((line) => [
                  line.orderItemId,
                  { itemId: line.itemId, warehouseId: "wh-1" },
                ]),
              )
            : null,
        ),
    },
    orders: {
      findById: (id, tenantId, tx) => {
        facts.reconcileFirst.push("order");
        return wired.orderRepository.findById(id, tenantId, tx);
      },
    },
    aliases: { aliasesOf: (_tenant, id) => Promise.resolve([id, id.toUpperCase()]) },
    fulfilments: {
      // The parcels sit under the order id's old spelling: only a reader that asks for every spelling sees them.
      findAllByOrderRefs: (refs) =>
        Promise.resolve(
          new Map(
            refs
              .filter((ref) => ref !== ref.toLowerCase())
              .map((ref) => [
                ref,
                facts.fulfilments.map(
                  ({ line, quantity, status }, index) =>
                    ({
                      id: { toString: () => `f-${String(index)}` },
                      status: { value: status },
                      items: [{ productRef: product(line), orderItemRef: ids[line], quantity }],
                    }) as unknown as FulfillmentOrder,
                ),
              ]),
          ),
        ),
    },
    returns: {
      listByOrderTolerant: () =>
        Promise.resolve({
          returns: facts.returns.map(
            ({ line, quantity, status }, index) =>
              ({
                id: { toString: () => `r-${String(index)}` },
                status: { value: status },
                items: [
                  {
                    productRef: product(line),
                    variantRef: null,
                    orderItemRef: ids[line],
                    quantity,
                  },
                ],
                attempts: [],
                storedDecision: {},
              }) as unknown as ReturnRequest,
          ),
          unreadable: facts.unreadable,
        }),
    },
  });

  const reserve = (
    n: number,
    lines: readonly (readonly [
      line: number,
      from: RefundLineSource,
      quantity: number,
      restockItemId?: string,
    ])[],
    overrides: Partial<NewRefundRequest> & { readonly refundableMinor?: number } = {},
  ) => {
    const { refundableMinor = 4_090, ...rest } = overrides;
    return refunds.reserve(
      {
        tenantId: TENANT,
        refundableMinor,
        refunds: [],
        now: NOW,
        request: {
          id: attempt(n),
          orderId,
          refundKey: `${orderId}:order-refund:${attempt(n)}`,
          amountMinor: 100,
          shippingMinor: 0,
          currency: "EGP",
          reason: null,
          notifyCustomer: true,
          actorId: "staff-1",
          createdAt: NOW,
          lines: lines.map(([line, from, quantity, restockItemId]) => ({
            orderItemId: ids[line] ?? "",
            from,
            quantity,
            restockItemId,
          })),
          ...rest,
        },
      },
      {},
    );
  };
  /** [unshipped, shipped, in an open fulfilment, on a return] per line, shirts first. */
  const limits = async () => {
    const read = await refunds.read(TENANT, orderId, {});
    return ids.map((id) => {
      const line = read?.lines.find((one) => one.orderItemId === id);
      return [line?.unfulfilled, line?.fulfilled, line?.inOpenFulfilment, line?.onReturn];
    });
  };
  const stored = () => wired.refundRequestRepository.listByOrder(orderId, TENANT);
  const settle = (n: number, to: "done" | "void") =>
    wired.refundRequestRepository.settle(attempt(n), to, NOW, TENANT, {});
  return { facts, refunds, reserve, limits, stored, settle, orderId, ids };
}

describe("what can be refunded", () => {
  it("shows what was paid for each line, and the shipping the customer really paid", async () => {
    const w = await world();
    const read = await w.refunds.read(TENANT, w.orderId.toUpperCase(), {});
    const net = w.ids.map((id) => read?.lines.find((line) => line.orderItemId === id)?.netMinor);
    expect(net).toEqual([3_077, 513]);
    expect(read?.shipping).toEqual({ paidMinor: 500, refundedMinor: 0 });
    expect(await w.refunds.read("another-shop", w.orderId, {})).toBeNull();
  });

  it("splits a line by where its units are", async () => {
    const w = await world();
    expect(await w.limits()).toEqual([
      [3, 0, 0, 0],
      [1, 0, 0, 0],
    ]);
    w.facts.fulfilments = [
      { line: 0, quantity: 1, status: "delivered" },
      { line: 0, quantity: 1, status: "created" },
      { line: 1, quantity: 1, status: "cancelled" },
    ];
    expect(await w.limits()).toEqual([
      [1, 1, 1, 0],
      [1, 0, 0, 0],
    ]);
  });

  it("leaves units on a return to that return, unless it was rejected", async () => {
    const w = await world();
    w.facts.fulfilments = [{ line: 0, quantity: 3, status: "delivered" }];
    w.facts.returns = [
      { line: 0, quantity: 2, status: "requested" },
      { line: 0, quantity: 1, status: "rejected" },
    ];
    expect((await w.limits())[0]).toEqual([0, 1, 0, 2]);
  });

  it("a return made before the units shipped claims them too", async () => {
    const w = await world();
    w.facts.returns = [{ line: 0, quantity: 2, status: "requested" }];
    expect((await w.limits())[0]).toEqual([1, 0, 0, 2]);
  });

  it("offers no units of a line whose records disagree; a return nobody can read blocks them all", async () => {
    const w = await world();
    w.facts.fulfilments = [{ line: 0, quantity: 4, status: "delivered" }];
    const read = await w.refunds.read(TENANT, w.orderId, {});
    expect(read?.lines.map((line) => [line.exact, line.unfulfilled + line.fulfilled])).toEqual(
      expect.arrayContaining([
        [false, 0],
        [true, 1],
      ]),
    );
    w.facts.fulfilments = [];
    w.facts.unreadable = [{ returnId: "r-x", orderRef: w.orderId }];
    expect((await w.refunds.read(TENANT, w.orderId, {}))?.lines.map((line) => line.exact)).toEqual([
      false,
      false,
    ]);
  });
});

describe("reserving a refund", () => {
  it("stores the choice as open, prices each part so the parts add up, and holds the units", async () => {
    const w = await world();
    w.facts.fulfilments = [{ line: 0, quantity: 1, status: "delivered" }];
    const first = await w.reserve(
      1,
      [
        [0, "unfulfilled", 1],
        [0, "fulfilled", 1],
      ],
      { shippingMinor: 200, reason: "late" },
    );
    expect(first).toMatchObject({ reserved: true, request: { state: "open", settledAt: null } });
    expect(w.facts.reconcileFirst.slice(0, 2)).toEqual(["reconcile", "order"]);
    expect(await w.reserve(2, [[0, "unfulfilled", 1]])).toMatchObject({ reserved: true });
    const stored = await w.stored();
    expect(
      stored.map(({ state, reason, shippingMinor }) => [state, reason, shippingMinor]),
    ).toEqual([
      ["open", "late", 200],
      ["open", null, 0],
    ]);
    const amounts = stored.flatMap(({ lines }) => lines.map((line) => line.amountMinor));
    expect(amounts.reduce((total, amount) => total + amount, 0)).toBe(3_077);
    expect((await w.limits())[0]).toEqual([0, 0, 0, 0]);
  });

  it.each([
    ["more unshipped units than are left", [[0, "unfulfilled", 4]]],
    ["units that never shipped, as shipped", [[0, "fulfilled", 1]]],
    ["a line of another order", [[9, "unfulfilled", 1]]],
  ] as const)("refuses %s and answers with today's limits", async (_name, lines) => {
    const w = await world();
    const result = await w.reserve(1, lines);
    expect(result).toMatchObject({ reserved: false, reason: "quantities_changed" });
    expect("lines" in result && result.lines).toHaveLength(2);
    expect(await w.stored()).toEqual([]);
  });

  it("the second of two people who chose the same units is refused, until the first is proven unpaid", async () => {
    const w = await world();
    await w.reserve(1, [[1, "unfulfilled", 1]]);
    expect(await w.reserve(2, [[1, "unfulfilled", 1]])).toMatchObject({
      reason: "quantities_changed",
    });
    await w.settle(1, "void");
    expect(await w.reserve(2, [[1, "unfulfilled", 1]])).toMatchObject({ reserved: true });
  });

  it("stops at the shipping that was paid and at the money that is left", async () => {
    const w = await world();
    expect(await w.reserve(1, [], { shippingMinor: 501 })).toEqual({
      reserved: false,
      reason: "shipping_too_high",
      shippingMinor: 500,
    });
    expect(await w.reserve(1, [], { shippingMinor: 300 })).toMatchObject({ reserved: true });
    expect(await w.reserve(2, [], { shippingMinor: 201 })).toMatchObject({ shippingMinor: 200 });
    await w.settle(1, "void");
    expect(await w.reserve(2, [], { shippingMinor: 500 })).toMatchObject({ reserved: true });
    expect(await w.reserve(3, [], { amountMinor: 901, refundableMinor: 900 })).toEqual({
      reserved: false,
      reason: "amount_too_high",
      refundableMinor: 900,
    });
    expect(await w.reserve(3, [], { amountMinor: 900, refundableMinor: 900 })).toMatchObject({
      reserved: true,
    });
  });

  it("the same attempt again answers what was stored, even when nothing is left for a new one", async () => {
    const w = await world();
    await w.reserve(1, [[0, "unfulfilled", 3]]);
    expect(await w.reserve(1, [[0, "unfulfilled", 3]])).toMatchObject({
      reason: "attempt_exists",
      request: { id: attempt(1), state: "open" },
    });
    expect(await w.stored()).toHaveLength(1);
  });

  it("stores where the units go back to, and only for the lines that asked", async () => {
    const w = await world();
    w.facts.fulfilments = [
      { line: 0, quantity: 3, status: "delivered" },
      { line: 1, quantity: 1, status: "delivered" },
    ];
    const read = await w.refunds.read(TENANT, w.orderId, {});
    expect(read?.lines.map((line) => line.restock?.state)).toEqual(["ready", "ready"]);
    expect(
      await w.reserve(1, [
        [0, "fulfilled", 2, SHELF],
        [1, "fulfilled", 1],
      ]),
    ).toMatchObject({ reserved: true });
    const [request] = await w.stored();
    const restockOf = (line: number) =>
      request?.lines.find((one) => one.orderItemId === w.ids[line])?.restock;
    expect(restockOf(0)).toEqual({ itemId: SHELF, warehouseId: "wh-1", quantity: null });
    expect(restockOf(1)).toBeUndefined();
  });

  it("a line with nothing shipped has no place to go back to", async () => {
    const w = await world();
    const read = await w.refunds.read(TENANT, w.orderId, {});
    expect(read?.lines.map((line) => line.restock)).toEqual([undefined, undefined]);
  });

  it("stores nothing when the units cannot go back there any more, and says what can", async () => {
    const w = await world();
    w.facts.fulfilments = [{ line: 0, quantity: 3, status: "delivered" }];
    w.facts.shelf = null;
    const refused = await w.reserve(1, [[0, "fulfilled", 1, SHELF]]);
    expect(refused).toMatchObject({ reserved: false, reason: "restock_unavailable" });
    expect(
      "lines" in refused && refused.lines.find((line) => line.orderItemId === w.ids[0])?.restock,
    ).toEqual({ state: "review", candidates: [] });
    expect(await w.stored()).toEqual([]);
    expect(await w.reserve(1, [[0, "fulfilled", 1]])).toMatchObject({ reserved: true });
  });

  it("units that never shipped cannot be asked back into stock", async () => {
    const w = await world();
    expect(await w.reserve(1, [[0, "unfulfilled", 1, SHELF]])).toMatchObject({
      reason: "restock_unavailable",
    });
    expect(await w.stored()).toEqual([]);
  });

  it("an unknown order stores nothing", async () => {
    const w = await world();
    expect(await w.reserve(1, [], { orderId: attempt(9) })).toEqual({
      reserved: false,
      reason: "order_not_found",
    });
  });
});

describe("a line that recorded its own discount", () => {
  it("is refunded at what was paid for it: one full-price unit at the full price", async () => {
    // All 3.50 off the shirts; the cap was bought at full price. No tax, so nothing else is shared.
    const { reserve, refunds, orderId } = await world({ discounts: [350, 0], taxMinor: 0 });
    const facts = await refunds.read(TENANT, orderId, undefined);
    expect(facts?.lines.map((line) => line.netMinor)).toEqual([2_650, 500]);

    const outcome = await reserve(1, [[1, "unfulfilled", 1]], { refundableMinor: 3_650 });

    expect(outcome).toMatchObject({
      reserved: true,
      request: { lines: [{ quantity: 1, amountMinor: 500 }] },
    });
  });
});
