import { describe, expect, it } from "vitest";
import { orderEdit, orderEditSnapshotFixture } from "../testing/order-edit-record-fixture";
import { editableOrder, orderEditLine, snapshotOf } from "../testing/order-edit-fixture";
import { id } from "../testing/order-refund-fixture";
import { assertNewOrderEdit, orderEditSnapshot, parseOrderEditSnapshot } from "./order-edit-record";

describe("orderEditSnapshot", () => {
  it("keeps the lines and totals as they are, and reads back", () => {
    const order = editableOrder(
      [
        orderEditLine(1, snapshotOf("tee", 50_000), 2, 10_000),
        orderEditLine(2, snapshotOf("old", 100, null), 1, 0),
      ],
      { shippingMinor: 6_000 },
    );
    const snapshot = orderEditSnapshot(order.items, order.totals!);
    expect(snapshot).toMatchObject({
      lines: [
        {
          orderItemId: id(1),
          productRef: "tee",
          variantRef: "tee-v",
          name: "tee",
          variantTitle: null,
          sku: "SKU-tee-v",
          unitPriceMinor: 50_000,
          quantity: 2,
          discountMinor: 10_000,
        },
        { orderItemId: id(2), variantRef: null, sku: null, discountMinor: 0 },
      ],
      subtotalMinor: 100_100,
      discountMinor: 10_000,
      shippingMinor: 6_000,
      shippingDiscountMinor: 0,
      taxMinor: 0,
      taxIncluded: false,
      totalMinor: 96_100,
      currency: "EGP",
    });
    expect(parseOrderEditSnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
  });

  it("gives an old order's lines their share of its discount", () => {
    const order = editableOrder([orderEditLine(1, snapshotOf("tee", 100), 1)], {
      discountMinor: 7,
    });
    expect(orderEditSnapshot(order.items, order.totals!).lines[0]?.discountMinor).toBe(7);
  });
});

describe("parseOrderEditSnapshot", () => {
  const good = orderEditSnapshotFixture();
  const line = good.lines[0]!;

  it.each([
    ["not an object", "x"],
    ["a list", []],
    ["no lines", { ...good, lines: [] }],
    ["lines that are not a list", { ...good, lines: {} }],
    ["a line without an id", { ...good, lines: [{ ...line, orderItemId: "" }] }],
    ["a quantity of nothing", { ...good, lines: [{ ...line, quantity: 0 }] }],
    ["a price that is text", { ...good, lines: [{ ...line, unitPriceMinor: "1" }] }],
    ["a missing sku", { ...good, lines: [{ ...line, sku: undefined }] }],
    ["a missing total", { ...good, totalMinor: undefined }],
    ["a negative amount", { ...good, discountMinor: -1 }],
    ["a fraction", { ...good, taxMinor: 1.5 }],
    ["tax included that is not a yes or no", { ...good, taxIncluded: "no" }],
    ["no currency", { ...good, currency: "" }],
  ])("throws on %s", (_name, value) => {
    expect(() => parseOrderEditSnapshot(value)).toThrow(/Corrupt order edit/);
  });
});

describe("the custom discount of a snapshot (wave 3b-4b)", () => {
  const good = orderEditSnapshotFixture();
  const terms = { valueType: "percentage", value: 10, reason: null, amountMinor: 10_000 };

  it("is taken from the order's marker", () => {
    const order = editableOrder([orderEditLine(1, snapshotOf("tee", 50_000), 2, 10_000)], {
      discounts: [
        {
          title: "Custom discount",
          discountClass: "order",
          amountMinor: 10_000,
          custom: { valueType: "percentage", value: 10, reason: null, lines: { [id(1)]: 10_000 } },
        },
      ],
    });
    const snapshot = orderEditSnapshot(order.items, order.totals!);
    expect(snapshot.customDiscount).toEqual(terms);
    expect(parseOrderEditSnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
  });

  it("an older row without the key has none", () => {
    const { customDiscount: _none, ...older } = good;
    expect(parseOrderEditSnapshot(older).customDiscount).toBeNull();
  });

  it.each([
    ["not an object", "x"],
    ["terms out of range", { ...terms, value: 101 }],
    ["no amount", { ...terms, amountMinor: undefined }],
    ["an amount of nothing", { ...terms, amountMinor: 0 }],
    ["a missing reason", { ...terms, reason: undefined }],
  ])("throws on %s", (_name, customDiscount) => {
    expect(() => parseOrderEditSnapshot({ ...good, customDiscount })).toThrow(/Corrupt order edit/);
  });
});

describe("assertNewOrderEdit", () => {
  it("accepts a reason of 500 and none at all", () => {
    expect(() => assertNewOrderEdit(orderEdit({ reason: "x".repeat(500) }))).not.toThrow();
    expect(() => assertNewOrderEdit(orderEdit({ reason: null }))).not.toThrow();
  });

  it.each([
    ["an empty reason", { reason: "" }],
    ["a long reason", { reason: "x".repeat(501) }],
    ["no actor", { actorId: " " }],
    ["an attempt that is not a uuid", { attemptId: "1" }],
    ["an order that is not a uuid", { orderId: "1" }],
    ["a corrupt before", { before: {} as never }],
    ["a corrupt after", { after: {} as never }],
  ])("refuses %s", (_name, over) => {
    expect(() => assertNewOrderEdit(orderEdit(over))).toThrow();
  });
});
