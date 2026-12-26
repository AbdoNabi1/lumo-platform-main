import { describe, expect, it } from "vitest";
import type { FulfillmentOrder } from "@platform/fulfillment";
import type { Shipment } from "@platform/shipping";
import {
  editVerdictOf,
  OrderEdits,
  stockChangesOf,
  type OrderEditFacts,
  type OrderEditsDeps,
} from "./order-edit";

/** Wave 3b-4a: the two pure rules of an edit. */

const ORDER_ID = "order-1";
const cash = {
  orderRef: ORDER_ID,
  provider: "cod",
  status: { value: "created" },
  charges: [],
  refunds: [],
  authorizedAmount: undefined,
};
const line = (unfulfilled = 0, fulfilled = 0) => ({ refunded: { unfulfilled, fulfilled } });
const order = (over: Record<string, unknown> = {}) => ({
  id: { toString: () => ORDER_ID },
  history: [{ type: "created" }],
  paymentRef: "pi-1",
  items: [line()],
  totals: {},
  ...over,
});
const work = (status: string, shipment?: string, pending = false) => ({
  fulfilment: { id: { toString: () => "f" }, status: { value: status }, items: [] },
  shipment:
    shipment === undefined
      ? null
      : ({
          status: { value: shipment },
          pendingLabelAttempt: () => (pending ? {} : undefined),
        } as unknown as Shipment),
});
const facts = (
  over: {
    order?: Record<string, unknown>;
    payment?: Record<string, unknown> | null;
    parts?: readonly ReturnType<typeof work>[];
    records?: boolean;
  } = {},
): OrderEditFacts =>
  ({
    order: order(over.order),
    payment: over.payment === null ? null : { ...cash, ...over.payment },
    parts: (over.parts ?? []).map(({ fulfilment, shipment }) => ({
      fulfilment: fulfilment as unknown as FulfillmentOrder,
      shipment,
    })),
    records: over.records ?? false,
  }) as unknown as OrderEditFacts;

const blockedBy = (over: Parameters<typeof facts>[0]) => editVerdictOf(facts(over)).blockedBy;

const CLOSED = { order: { history: [{ type: "created" }, { type: "cancelled" }] } };
const PAID = { payment: { status: { value: "captured" } } };
const SHIPPED = work("shipment_dispatched");
const LABEL = work("tracking_assigned", "label_created");
const NO_TOTALS = { totals: undefined };

describe("editVerdictOf", () => {
  it("an open, unpaid cash order with no work may be edited", () => {
    expect(editVerdictOf(facts())).toEqual({ blockedBy: null, stopsFulfilment: false });
  });

  it("names the first block: closed, payment, shipped, label, records, unsupported", () => {
    const all = {
      order: { ...CLOSED.order, ...NO_TOTALS },
      ...PAID,
      parts: [SHIPPED, LABEL],
      records: true,
    };
    expect(blockedBy(all)).toBe("closed");
    const open = { ...all, order: NO_TOTALS };
    expect(blockedBy(open)).toBe("payment");
    const unpaid = { ...open, payment: {} };
    expect(blockedBy(unpaid)).toBe("shipped");
    const unshipped = { ...unpaid, parts: [LABEL] };
    expect(blockedBy(unshipped)).toBe("label");
    const unlabelled = { ...unshipped, parts: [] };
    expect(blockedBy(unlabelled)).toBe("records");
    expect(blockedBy({ ...unlabelled, records: false })).toBe("unsupported");
  });

  it.each([
    ["no payment reference", { order: { paymentRef: undefined } }],
    ["a payment that is not found", { payment: null }],
    ["another order's payment", { payment: { orderRef: "order-2" } }],
    ["an online payment", { payment: { provider: "stripe" } }],
    ["cash being collected", { payment: { status: { value: "capture_requested" } } }],
    ["a charge", { payment: { charges: [{}] } }],
    ["a refund on the payment", { payment: { refunds: [{}] } }],
    ["an authorized amount", { payment: { authorizedAmount: {} } }],
    ["an order already paid", { order: { history: [{ type: "created" }, { type: "paid" }] } }],
  ])("%s blocks with payment", (_name, over) => {
    expect(blockedBy(over)).toBe("payment");
  });

  it.each([
    ["refunded units that had not shipped", line(1, 0)],
    ["refunded units that had shipped", line(0, 1)],
  ])("%s block with records", (_name, refunded) => {
    expect(blockedBy({ order: { items: [line(), refunded] } })).toBe("records");
  });

  it.each([
    ["delivered", work("delivered")],
    ["shipped", SHIPPED],
  ])("%s work blocks with shipped", (_name, part) => {
    expect(blockedBy({ parts: [part] })).toBe("shipped");
  });

  it.each([
    ["a fulfilment that cannot be stopped", work("tracking_assigned")],
    ["a label attempt that is open", work("packing_completed", "created", true)],
    ["a live parcel of stopped work", work("cancelled", "label_created")],
  ])("%s blocks with label", (_name, part) => {
    expect(blockedBy({ parts: [part] })).toBe("label");
  });

  it("open work that can be stopped is said, not blocked", () => {
    const parts = [work("packing_completed", "voided"), work("created")];
    expect(editVerdictOf(facts({ parts }))).toEqual({ blockedBy: null, stopsFulfilment: true });
    expect(editVerdictOf(facts({ parts: [work("cancelled", "voided")] }))).toEqual({
      blockedBy: null,
      stopsFulfilment: false,
    });
  });
});

const item = (id: string, productId: string, variantRef: string | undefined, quantity: number) => ({
  id: { toString: () => id },
  snapshot: { productId, variantRef },
  quantity,
});
const changes = (
  before: readonly ReturnType<typeof item>[],
  after: readonly ReturnType<typeof item>[],
) => stockChangesOf(before as never, after as never);

describe("stockChangesOf: the delta is per variant, not per line", () => {
  it("a line removed and its variant added back with the same units moves nothing", () => {
    expect(changes([item("a", "p", "v", 2)], [item("b", "p", "v", 2)])).toEqual({
      release: [],
      raise: [],
    });
  });

  it("added back with fewer units releases only the difference and keeps the rest needed", () => {
    expect(changes([item("a", "p", "v", 3)], [item("b", "p", "v", 1)])).toEqual({
      release: [{ productId: "p", variantId: "v", quantity: 2, stillNeeded: 1 }],
      raise: [],
    });
  });

  it("every old line of a product that gives back is listed, with the units it keeps, not the new ones", () => {
    const before = [item("a", "p", "v1", 3), item("b", "p", "v2", 1), item("c", "q", "w", 1)];
    const after = [item("a", "p", "v1", 1), item("b", "p", "v2", 3), item("c", "q", "w", 1)];
    expect(changes(before, after)).toEqual({
      release: [
        { productId: "p", variantId: "v1", quantity: 2, stillNeeded: 1 },
        { productId: "p", variantId: "v2", quantity: 0, stillNeeded: 1 },
      ],
      raise: [{ productId: "p", variantRef: "v2", quantity: 2 }],
    });
  });

  it("two lines of one variant share one count, on one of them", () => {
    const before = [item("a", "p", undefined, 2), item("b", "p", undefined, 1)];
    expect(changes(before, [item("a", "p", undefined, 1)])).toEqual({
      release: [
        { productId: "p", variantId: null, quantity: 2, stillNeeded: 1 },
        { productId: "p", variantId: null, quantity: 0, stillNeeded: 0 },
      ],
      raise: [],
    });
  });

  it("a removed product gives back everything; a new one is only held", () => {
    expect(changes([item("a", "p", "v", 2)], [item("n", "q", "w", 4)])).toEqual({
      release: [{ productId: "p", variantId: "v", quantity: 2, stillNeeded: 0 }],
      raise: [{ productId: "q", variantRef: "w", quantity: 4 }],
    });
  });
});

describe("OrderEdits.save: the order of its steps", () => {
  it("locks before it reads or writes anything, releases before it holds, and records last", async () => {
    const steps: string[] = [];
    const step =
      <T>(name: string, answer: T) =>
      () => {
        steps.push(name);
        return Promise.resolve(answer);
      };
    const old = item("a", "p", "v1", 2);
    const stored = {
      ...order({ items: [{ ...old, ...line() }], totals: { totalMinor: 100 } }),
      version: 3,
      staffMayCancel: true,
      applyEdit: () => undefined,
      totalAmount: () => ({}),
    };
    const open = {
      id: { toString: () => "f" },
      status: { value: "created" },
      items: [],
      cancelForOrder: () => undefined,
    };
    const snapshot = {
      id: { toString: () => "a" },
      snapshot: { productId: "p", variantRef: "v1", name: "n", unitPrice: { amountMinor: 1 } },
      quantity: 2,
      discountMinor: 0,
    };
    const totals = { discountMinor: 0, totalMinor: 100, discounts: [] };
    Object.assign(stored, { items: [{ ...snapshot, ...line() }] });
    Object.assign(stored.totals ?? {}, totals, { totalMinor: 200 });
    const deps = {
      lockOrder: step("lock", { exists: true, open: true }),
      edits: { findByAttempt: step("attempt", null), insertIfAbsent: step("record", true) },
      orders: { findById: step("order", stored), saveEdited: step("lines", undefined) },
      payments: {
        findById: step("payment", { ...cash, reprice: () => undefined }),
        saveRepriced: step("amount", undefined),
      },
      aliases: { aliasesOf: step("work", [ORDER_ID]) },
      fulfilments: {
        findAllByOrderRefs: step("work", new Map([[ORDER_ID, [open]]])),
        save: step("cancel", undefined),
      },
      shipments: { findByFulfillmentRef: step("work", null) },
      refundRecords: { listByOrder: step("records", []) },
      refundRequests: { listByOrder: step("records", []) },
      returns: { listByOrderTolerant: step("records", { returns: [], unreadable: [] }) },
      release: { executeIn: step("release", { ok: true }) },
      hold: { executeIn: step("hold", { ok: true }) },
      warehouses: { list: step("locations", { items: [] }) },
      idGenerator: { generate: () => "id" },
      clock: { now: () => new Date(0) },
    } as unknown as OrderEditsDeps;
    const outcome = await new OrderEdits(deps).save(
      {
        tenantId: "t",
        attemptId: "x",
        orderId: ORDER_ID,
        actorId: "s",
        reason: null,
        orderVersion: 3,
        items: [{ ...snapshot, quantity: 1 }] as never,
        totals: totals as never,
        hold: [{ productId: "q", variantId: "w", quantity: 1, policy: "deny" }],
      },
      {},
    );
    expect(outcome.saved).toBe(true);
    expect(steps[0]).toBe("lock");
    expect(steps.filter((name, at) => steps[at - 1] !== name && name !== "work")).toEqual([
      "lock",
      "attempt",
      "order",
      "payment",
      "records",
      "cancel",
      "release",
      "locations",
      "hold",
      "amount",
      "lines",
      "record",
    ]);
  });
});
