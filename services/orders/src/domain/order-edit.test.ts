import { BusinessRuleError, Money, UniqueEntityId } from "@platform/domain";
import { describe, expect, it } from "vitest";
import { id } from "../testing/order-refund-fixture";
import { editableOrder, MUG, orderEditLine, snapshotOf, TEE } from "../testing/order-edit-fixture";
import {
  addedLineSnapshot,
  editedLines,
  editedTotals,
  type OrderEditAddedLine,
} from "./order-edit";
import { OrderItem } from "./order-item";
import { netLineAmounts } from "./refund-quote";
import { OrderTotalsSnapshot } from "./value-objects/order-totals-snapshot";
import { ProductSnapshot } from "./value-objects/product-snapshot";
import type { Order } from "./order";

/** Tee 2 x 500.00 with 100.00 off, mug 1 x 300.00 with nothing off. */
const two = () => editableOrder([orderEditLine(1, TEE, 2, 10_000), orderEditLine(2, MUG, 1, 0)]);
const added = (
  n: number,
  snapshot = snapshotOf("cap", 2_000),
  quantity = 1,
): OrderEditAddedLine => ({
  id: id(n),
  snapshot,
  quantity,
});
function lines(order: Order, change: Partial<Parameters<typeof editedLines>[1]>) {
  const result = editedLines(order, { lines: [], add: [], ...change });
  if (typeof result === "string") throw new Error(result);
  return result.items.map((item) => [item.id.toString(), item.quantity, item.discountMinor]);
}
const refusal = (order: Order, change: Partial<Parameters<typeof editedLines>[1]>) => {
  const result = editedLines(order, { lines: [], add: [], ...change });
  return typeof result === "string" ? result : result.items;
};
const set = (n: number, quantity: number) => ({ orderItemId: id(n), quantity });

describe("editedLines: discounts are kept, never worked out again", () => {
  it.each([
    [1, 5_000],
    [2, 10_000],
    [3, 10_000],
  ])("tee at %i units keeps %i off", (quantity, discount) => {
    expect(lines(two(), { lines: [set(1, quantity)] })).toEqual([
      [id(1), quantity, discount],
      [id(2), 1, 0],
    ]);
  });

  it("a removed line and its discount go", () => {
    expect(lines(two(), { lines: [set(1, 0)] })).toEqual([[id(2), 1, 0]]);
  });

  it("rounds a smaller line's discount down", () => {
    const order = editableOrder([orderEditLine(1, TEE, 3, 1_000)]);
    expect(lines(order, { lines: [set(1, 2)] })).toEqual([[id(1), 2, 666]]);
  });

  it("an added line has no discount and comes after the others", () => {
    expect(lines(two(), { add: [added(3)] })).toEqual([
      [id(1), 2, 10_000],
      [id(2), 1, 0],
      [id(3), 1, 0],
    ]);
  });

  it("without recorded discounts, a line first gets the share netLineAmounts gives it", () => {
    const order = editableOrder([orderEditLine(1, TEE, 2), orderEditLine(2, MUG, 1)], {
      discountMinor: 13_000,
    });
    const paid = netLineAmounts(
      order.items.map((item) => ({
        orderItemId: item.id.toString(),
        unitPriceMinor: item.snapshot.unitPrice.amountMinor,
        quantity: item.quantity,
      })),
      {
        discountMinor: 13_000,
        taxMinor: 0,
        taxIncluded: false,
        shippingMinor: 0,
        shippingDiscountMinor: 0,
      },
    );
    expect([paid.get(id(1)), paid.get(id(2))]).toEqual([90_000, 27_000]);
    expect(lines(order, {})).toEqual([
      [id(1), 2, 10_000],
      [id(2), 1, 3_000],
    ]);
    expect(lines(order, { lines: [set(1, 1)] })).toEqual([
      [id(1), 1, 5_000],
      [id(2), 1, 3_000],
    ]);
  });

  it("the share does not depend on the order the lines are read in", () => {
    const order = editableOrder(
      [orderEditLine(2, snapshotOf("b", 100), 1), orderEditLine(1, snapshotOf("a", 100), 1)],
      { discountMinor: 1 },
    );
    expect(lines(order, {})).toEqual([
      [id(2), 1, 0],
      [id(1), 1, 1],
    ]);
  });
});

describe("editedLines: what it refuses", () => {
  it.each([
    ["UNKNOWN_LINE", { lines: [set(9, 1)] }],
    ["DUPLICATE_LINE", { lines: [set(1, 1), set(1, 2)] }],
    ["EMPTY_ORDER", { lines: [set(1, 0), set(2, 0)] }],
    ["INVALID_QUANTITY", { lines: [set(1, -1)] }],
    ["INVALID_QUANTITY", { lines: [set(1, 10_000)] }],
    ["INVALID_QUANTITY", { lines: [set(1, 1.5)] }],
    ["INVALID_QUANTITY", { add: [added(3, undefined, 0)] }],
    ["INVALID_QUANTITY", { add: [added(3, undefined, 10_000)] }],
    ["VARIANT_ALREADY_ON_ORDER", { add: [added(3, snapshotOf("tee", 1, "tee-v"))] }],
    ["VARIANT_ALREADY_ON_ORDER", { add: [added(3), added(4)] }],
  ])("%s for %j", (code, change) => {
    expect(refusal(two(), change)).toBe(code);
  });

  it("allows 9999 units, and 100 lines but not 101", () => {
    expect(typeof refusal(two(), { lines: [set(1, 9_999)] })).not.toBe("string");
    const many = (n: number) =>
      Array.from({ length: n }, (_, i) => added(100 + i, snapshotOf(`p${i}`, 1)));
    expect(refusal(two(), { add: many(98) })).toHaveLength(100);
    expect(refusal(two(), { add: many(99) })).toBe("TOO_MANY_LINES");
  });

  it("allows the variant of a line removed in the same edit", () => {
    const tee = added(3, snapshotOf("tee", 60_000, "tee-v"));
    expect(lines(two(), { lines: [set(1, 0)], add: [tee] })).toEqual([
      [id(2), 1, 0],
      [id(3), 1, 0],
    ]);
  });

  it("allows another variant of a product on the order", () => {
    expect(typeof refusal(two(), { add: [added(3, snapshotOf("tee", 1, "tee-xl"))] })).not.toBe(
      "string",
    );
  });

  it("matches a line without a variant by its product", () => {
    const old = editableOrder([orderEditLine(1, snapshotOf("tee", 100, null), 1, 0)]);
    expect(refusal(old, { add: [added(3, snapshotOf("tee", 100, "tee-v"))] })).toBe(
      "VARIANT_ALREADY_ON_ORDER",
    );
  });
});

const discounts = [
  { title: "A", code: "A", discountClass: "order", amountMinor: 7_000 },
  { title: "Free shipping", discountClass: "shipping", amountMinor: 6_000 },
  { title: "B", discountClass: "product", amountMinor: 3_000 },
];
const withEntries = () =>
  editableOrder([orderEditLine(1, TEE, 2, 10_000), orderEditLine(2, MUG, 1, 0)], {
    discountMinor: 10_000,
    shippingMinor: 6_000,
    shippingDiscountMinor: 6_000,
    discounts,
    shippingMethod: "standard",
    shippingName: "Standard",
  });
const noTax = { taxMinor: 0, included: false };
function totals(
  order: Order,
  change: Parameters<typeof editedLines>[1]["lines"],
  fee: number,
  tax = noTax,
) {
  const edited = editedLines(order, { lines: change, add: [] });
  if (typeof edited === "string") throw new Error(edited);
  return editedTotals(order, edited.items, { shippingMinor: fee, tax, custom: edited.custom });
}
function snapshot(value: ReturnType<typeof editedTotals>): OrderTotalsSnapshot {
  if (typeof value === "string") throw new Error(value);
  return value;
}

describe("editedTotals", () => {
  it("shrinks the entries so that they still add up, the two groups apart", () => {
    const next = snapshot(totals(withEntries(), [set(1, 1)], 6_000));
    expect(next).toMatchObject({
      subtotalMinor: 80_000,
      discountMinor: 5_000,
      shippingMinor: 6_000,
      shippingDiscountMinor: 6_000,
      totalMinor: 75_000,
      currency: "EGP",
      shippingMethod: "standard",
      shippingName: "Standard",
    });
    expect(next.discounts).toEqual([
      { title: "A", code: "A", discountClass: "order", amountMinor: 3_500 },
      discounts[1],
      { title: "B", discountClass: "product", amountMinor: 1_500 },
    ]);
  });

  it.each([
    [4_000, 4_000, [3_500, 4_000, 1_500], 79_000 - 4_000],
    [0, 0, [3_500, 1_500], 75_000],
    [9_000, 6_000, [3_500, 6_000, 1_500], 78_000],
  ])("fee %i: the shipping discount is never above it", (fee, off, amounts, total) => {
    const next = snapshot(totals(withEntries(), [set(1, 1)], fee));
    expect(next.shippingDiscountMinor).toBe(off);
    expect(next.discounts.map((entry) => entry.amountMinor)).toEqual(amounts);
    expect(next.totalMinor).toBe(total);
  });

  it("shares by largest remainder and drops an entry that reaches nothing", () => {
    const order = editableOrder([orderEditLine(1, TEE, 2, 2)], {
      discountMinor: 2,
      discounts: [
        { title: "A", discountClass: "order", amountMinor: 1 },
        { title: "B", discountClass: "order", amountMinor: 1 },
      ],
    });
    expect(snapshot(totals(order, [set(1, 1)], 0)).discounts).toEqual([
      { title: "A", discountClass: "order", amountMinor: 1 },
    ]);
  });

  it("leaves the list empty on an order that recorded no entries", () => {
    const next = snapshot(totals(two(), [set(1, 1)], 0));
    expect(next.discountMinor).toBe(5_000);
    expect(next.discounts).toEqual([]);
  });

  it.each([
    [false, 82_100],
    [true, 75_000],
  ])("tax included %s: total %i", (included, total) => {
    const next = snapshot(totals(withEntries(), [set(1, 1)], 6_000, { taxMinor: 7_100, included }));
    expect(next).toMatchObject({ taxMinor: 7_100, taxIncluded: included, totalMinor: total });
  });

  it("refuses a total below 1 or above the column", () => {
    const free = editableOrder([orderEditLine(1, TEE, 2, 100_000)], { discountMinor: 100_000 });
    expect(totals(free, [set(1, 1)], 0)).toBe("TOTAL_OUT_OF_RANGE");
    expect(totals(free, [set(1, 1)], 1)).toMatchObject({ totalMinor: 1 });
    const dear = editableOrder([orderEditLine(1, snapshotOf("car", 2_000_000_000), 1, 0)]);
    expect(totals(dear, [], 147_483_647)).toMatchObject({ totalMinor: 2_147_483_647 });
    expect(totals(dear, [], 147_483_648)).toBe("TOTAL_OUT_OF_RANGE");
    expect(totals(dear, [set(1, 2)], 0)).toBe("TOTAL_OUT_OF_RANGE");
  });
});

describe("Order.applyEdit", () => {
  const edit = (order: Order) => {
    const edited = editedLines(order, { lines: [set(1, 1)], add: [] });
    if (typeof edited === "string") throw new Error(edited);
    const { items, custom } = edited;
    return {
      items,
      totals: snapshot(editedTotals(order, items, { shippingMinor: 0, tax: noTax, custom })),
    };
  };

  it("replaces the lines and totals; no event and no history row", () => {
    const order = two();
    order.pullDomainEvents();
    const history = order.history.length;
    const next = edit(order);
    order.applyEdit(next);
    expect(order.items.map((item) => item.quantity)).toEqual([1, 1]);
    expect(order.totalAmount().amountMinor).toBe(75_000);
    expect(order.history).toHaveLength(history);
    expect(order.pullDomainEvents()).toEqual([]);
  });

  it.each([
    [
      "a cancelled order",
      (order: Order) => {
        order.cancel(id(61), new Date(1));
      },
    ],
    [
      "a paid order",
      (order: Order) => {
        order.confirm(id(60), new Date(1));
        order.markAwaitingPayment(id(61), new Date(1));
        order.requestPayment("pay-1", id(62), new Date(1));
        order.completePayment("pay-1", id(63), new Date(1));
      },
    ],
  ])("refuses %s", (_name, move) => {
    const order = two();
    const next = edit(order);
    move(order);
    expect(() => order.applyEdit(next)).toThrow(BusinessRuleError);
    expect(order.items.map((item) => item.quantity)).toEqual([2, 1]);
  });

  it("refuses an order without totals", () => {
    const order = editableOrder([orderEditLine(1, TEE, 2, 0)], {}, "legacy");
    const next = { items: order.items, totals: two().totals as OrderTotalsSnapshot };
    expect(() => order.applyEdit(next)).toThrow(/totals/);
  });

  it.each([
    ["no lines", { items: [] }],
    ["a repeated id", { items: "repeat" }],
    ["lines that do not make the subtotal", { totals: { subtotalMinor: 1 } }],
    ["discounts that do not add up", { totals: { discountMinor: 1 } }],
    ["a line without a recorded discount", { items: "unrecorded" }],
    ["another currency", { totals: { currency: "USD" } }],
  ])("refuses %s", (_name, wrong: { items?: unknown; totals?: object }) => {
    const order = two();
    const next = edit(order);
    const good = next.totals;
    const [first, second] = next.items as [OrderItem, OrderItem];
    const items =
      wrong.items === "repeat"
        ? [first, first]
        : wrong.items === "unrecorded"
          ? [first, OrderItem.create(second.id, second.snapshot, second.quantity)]
          : ((wrong.items as OrderItem[] | undefined) ?? next.items);
    const total = OrderTotalsSnapshot.create({
      subtotalMinor: wrong.items === "repeat" ? 100_000 : good.subtotalMinor,
      discountMinor: wrong.items === "repeat" ? 10_000 : good.discountMinor,
      taxMinor: 0,
      shippingMinor: 0,
      totalMinor: good.totalMinor,
      currency: "EGP",
      ...wrong.totals,
    });
    expect(() => order.applyEdit({ items, totals: total })).toThrow(BusinessRuleError);
    expect(order.items.map((item) => item.quantity)).toEqual([2, 1]);
  });

  it("refuses a line priced in another currency", () => {
    const order = two();
    const next = edit(order);
    const price = Money.create(50_000, "USD");
    if (!price.ok) throw new Error("fixture");
    const usd = ProductSnapshot.create("x", "x", price.value);
    if (!usd.ok) throw new Error("fixture");
    const items = [
      OrderItem.create(UniqueEntityId.from(id(1)), usd.value, 1, undefined, 5_000),
      next.items[1] as OrderItem,
    ];
    expect(() => order.applyEdit({ items, totals: next.totals })).toThrow(BusinessRuleError);
  });
});

describe("addedLineSnapshot: a catalog variant as a new line of an order", () => {
  const variant = {
    productId: "p",
    variantId: "v",
    sku: "SKU-1",
    title: "Cap",
    variantTitle: "Red",
    amountMinor: 2_000,
    currency: "EGP",
  };

  it("keeps today's price, the variant and its names", () => {
    const snapshot = addedLineSnapshot(variant);
    expect([snapshot.productId, snapshot.name, snapshot.variantRef]).toEqual(["p", "Cap", "v"]);
    expect([snapshot.sku, snapshot.variantTitle]).toEqual(["SKU-1", "Red"]);
    expect([snapshot.unitPrice.amountMinor, snapshot.unitPrice.currency]).toEqual([2_000, "EGP"]);
  });

  it("refuses a variant the order could not hold", () => {
    expect(() => addedLineSnapshot({ ...variant, title: " " })).toThrow();
    expect(() => addedLineSnapshot({ ...variant, amountMinor: -1 })).toThrow();
  });
});
