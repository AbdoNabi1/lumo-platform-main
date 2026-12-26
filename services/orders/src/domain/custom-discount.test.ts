import { describe, expect, it } from "vitest";
import { editableOrder, orderEditLine, snapshotOf } from "../testing/order-edit-fixture";
import { id } from "../testing/order-refund-fixture";
import {
  customDiscountOf,
  isCustomDiscountTerms,
  sameCustomDiscountTerms,
  type CustomDiscountTerms,
} from "./custom-discount";
import type { Order } from "./order";
import {
  editedLines,
  editedTotals,
  type OrderEditAddedLine,
  type OrderEditChanges,
} from "./order-edit";
import { OrderItem } from "./order-item";
import { netLineAmounts, shareByWeight } from "./refund-quote";
import { type OrderDiscountLine, OrderTotalsSnapshot } from "./value-objects/order-totals-snapshot";
import type { ProductSnapshot } from "./value-objects/product-snapshot";

/**
 * Wave 3b-4b: the one discount staff give by hand on an edited order. Goods of the worked examples:
 * 3 trains x 250.00 (line 1) + 2 bears x 17.50 (line 2) = 785.00, shipping 50.00, no tax.
 */
const TRAIN = snapshotOf("train", 25_000);
const BEAR = snapshotOf("bear", 1_750);
const goods = (shippingMinor = 5_000): Order =>
  editableOrder([orderEditLine(1, TRAIN, 3, 0), orderEditLine(2, BEAR, 2, 0)], { shippingMinor });

const percent = (value: number, reason: string | null = null): CustomDiscountTerms => ({
  valueType: "percentage",
  value,
  reason,
});
const fixed = (value: number, reason: string | null = null): CustomDiscountTerms => ({
  valueType: "fixed",
  value,
  reason,
});

interface Change {
  readonly set?: readonly (readonly [number, number])[];
  readonly add?: readonly OrderEditAddedLine[];
  readonly discount?: CustomDiscountTerms | null;
  readonly fee?: number;
}
const added = (n: number, snapshot: ProductSnapshot, quantity = 1): OrderEditAddedLine => ({
  id: id(n),
  snapshot,
  quantity,
});

/** The edit worked out as the admin does it; nothing of the order changes. */
function work(order: Order, change: Change) {
  const changes: OrderEditChanges = {
    lines: (change.set ?? []).map(([n, quantity]) => ({ orderItemId: id(n), quantity })),
    add: change.add ?? [],
    ...(change.discount === undefined ? {} : { discount: change.discount }),
  };
  const lines = editedLines(order, changes);
  if (typeof lines === "string") throw new Error(lines);
  const totals = editedTotals(order, lines.items, {
    shippingMinor: change.fee ?? order.totals?.shippingMinor ?? 0,
    tax: { taxMinor: 0, included: false },
    custom: lines.custom,
  });
  return { ...lines, totals };
}

/** ... and applied, as the save does it. */
function apply(order: Order, change: Change): Order {
  const { items, totals } = work(order, change);
  if (totals === "TOTAL_OUT_OF_RANGE") throw new Error(totals);
  order.applyEdit({ items, totals });
  return order;
}

const amounts = (order: Order) => ({
  discount: order.totals?.discountMinor,
  total: order.totals?.totalMinor,
  lines: order.items.map((item) => item.discountMinor),
});
const entries = (order: Order) => order.totals?.discounts ?? [];

describe("the worked examples of the plan", () => {
  it("1: 10% of the goods, worked out again for more trains, then removed", () => {
    const order = apply(goods(), { discount: percent(10) });
    expect(amounts(order)).toEqual({ discount: 7_850, total: 75_650, lines: [7_500, 350] });
    expect(entries(order)).toEqual([
      {
        title: "Custom discount",
        discountClass: "order",
        amountMinor: 7_850,
        custom: {
          valueType: "percentage",
          value: 10,
          reason: null,
          lines: { [id(1)]: 7_500, [id(2)]: 350 },
        },
      },
    ]);
    expect(customDiscountOf(order)).toEqual({ ...percent(10), amountMinor: 7_850 });

    apply(order, { set: [[1, 5]] });
    expect(amounts(order)).toEqual({ discount: 12_850, total: 120_650, lines: [12_500, 350] });

    apply(order, { discount: null });
    expect(amounts(order)).toEqual({ discount: 0, total: 133_500, lines: [0, 0] });
    expect(entries(order)).toEqual([]);
    expect(customDiscountOf(order)).toBeNull();
  });

  it("2: a fixed 100.00 is capped at the goods and comes back when they do", () => {
    const order = apply(goods(), { discount: fixed(10_000, "Sorry") });
    expect(amounts(order)).toMatchObject({ discount: 10_000, total: 73_500 });
    expect(entries(order)[0]?.title).toBe("Sorry");

    apply(order, { set: [[1, 0]] });
    expect(amounts(order)).toEqual({ discount: 3_500, total: 5_000, lines: [3_500] });
    expect(customDiscountOf(order)).toEqual({ ...fixed(10_000, "Sorry"), amountMinor: 3_500 });

    apply(order, { add: [added(3, TRAIN)] });
    expect(amounts(order)).toMatchObject({ discount: 10_000, total: 23_500 });
  });

  it("3: on top of a coupon, which shrinks on its own", () => {
    const coupon = { title: "C", code: "C", discountClass: "order", amountMinor: 7_850 };
    const order = editableOrder(
      [orderEditLine(1, TRAIN, 3, 7_500), orderEditLine(2, BEAR, 2, 350)],
      { shippingMinor: 5_000, discounts: [coupon] },
    );
    apply(order, { discount: percent(10) });
    expect(amounts(order)).toEqual({ discount: 14_915, total: 68_585, lines: [14_250, 665] });
    expect(entries(order).map((entry) => [entry.title, entry.amountMinor])).toEqual([
      ["C", 7_850],
      ["Custom discount", 7_065],
    ]);

    apply(order, { set: [[1, 1]] });
    expect(amounts(order)).toEqual({ discount: 5_415, total: 28_085, lines: [4_750, 665] });
    expect(entries(order).map((entry) => entry.amountMinor)).toEqual([2_850, 2_565]);
  });

  it("4: 100% leaves the shipping fee to pay, and nothing without one", () => {
    expect(work(goods(0), { discount: percent(100) }).totals).toBe("TOTAL_OUT_OF_RANGE");
    expect(work(goods(), { discount: percent(100) }).totals).toMatchObject({
      discountMinor: 78_500,
      totalMinor: 5_000,
    });
  });

  it("6: a refund suggests each line at its price less its whole discount", () => {
    const order = apply(goods(), { discount: percent(10) });
    const totals = order.totals as OrderTotalsSnapshot;
    const suggested = netLineAmounts(
      order.items.map((item) => ({
        orderItemId: item.id.toString(),
        unitPriceMinor: item.snapshot.unitPrice.amountMinor,
        quantity: item.quantity,
        discountMinor: item.discountMinor,
      })),
      totals,
    );
    expect([suggested.get(id(1)), suggested.get(id(2))]).toEqual([67_500, 3_150]);
  });
});

describe("5: a marker that no longer fits is an ordinary kept discount", () => {
  const marked = () => apply(goods(), { discount: percent(10) });
  /** The same order with other recorded lines or entries, as an older API may leave it. */
  function left(
    lineDiscounts: readonly (number | undefined)[],
    change: (entry: OrderDiscountLine) => readonly OrderDiscountLine[] = (entry) => [entry],
    quantities: readonly number[] = [3, 2],
  ): Order {
    const entry = entries(marked())[0] as OrderDiscountLine;
    const items = [TRAIN, BEAR].flatMap((snapshot, index) =>
      quantities[index] === 0
        ? []
        : [orderEditLine(index + 1, snapshot, quantities[index] ?? 1, lineDiscounts[index])],
    );
    const discounts = change(entry);
    return editableOrder(items, {
      discountMinor: discounts.reduce((sum, one) => sum + one.amountMinor, 0),
      shippingMinor: 5_000,
      discounts,
    });
  }
  const custom = (entry: OrderDiscountLine, over: object): OrderDiscountLine => ({
    ...entry,
    custom: { ...entry.custom, ...over } as NonNullable<OrderDiscountLine["custom"]>,
  });

  it("fits as it was stored", () => {
    expect(customDiscountOf(left([7_500, 350]))).not.toBeNull();
  });

  it.each<[string, () => Order]>([
    ["a line's recorded discount was lowered", () => left([7_000, 850])],
    ["a line is gone", () => left([7_850], (entry) => [entry], [3, 0])],
    ["there are two markers", () => left([15_000, 700], (entry) => [entry, entry])],
    [
      "its amount is not what its lines make",
      () => left([7_500, 351], (entry) => [{ ...entry, amountMinor: 7_851 }]),
    ],
    ["the lines' discounts are not recorded", () => left([undefined, undefined])],
    [
      "its type is unknown",
      () => left([7_500, 350], (entry) => [custom(entry, { valueType: "x" })]),
    ],
    [
      "its value is out of range",
      () => left([7_500, 350], (entry) => [custom(entry, { value: 101 })]),
    ],
    ["its reason is not text", () => left([7_500, 350], (entry) => [custom(entry, { reason: 1 })])],
    [
      "its lines are missing",
      () => left([7_500, 350], (entry) => [custom(entry, { lines: null })]),
    ],
    [
      "a share is negative",
      () =>
        left([7_500, 350], (entry) => [custom(entry, { lines: { [id(1)]: 7_900, [id(2)]: -50 } })]),
    ],
  ])("%s: no custom discount, the amounts stay", (_name, build) => {
    const order = build();
    const before = amounts(order);
    expect(customDiscountOf(order)).toBeNull();

    // An edit that changes no quantity keeps every amount, and the dead marker goes.
    const next = work(order, {});
    expect(next.custom).toBeNull();
    expect(next.totals).toMatchObject({ discountMinor: before.discount, totalMinor: before.total });
    expect((next.totals as OrderTotalsSnapshot).discounts.some((entry) => "custom" in entry)).toBe(
      false,
    );
  });

  it("an edit by code that does not know the marker: amounts unchanged, and a new one can be added", () => {
    const order = marked();
    // What the older `editedLines` and `shrunk` do: the line keeps its whole discount's share of the
    // units left, the entry is rescaled and `custom` is carried along as it was.
    const [train, bear] = order.items as [OrderItem, OrderItem];
    const items = [
      OrderItem.create(train.id, train.snapshot, 1, undefined, Math.floor(7_500 / 3)),
      bear,
    ];
    const [entry] = entries(order) as [OrderDiscountLine];
    const amountMinor = shareByWeight(2_850, [entry.amountMinor])[0] ?? 0;
    order.applyEdit({
      items,
      totals: OrderTotalsSnapshot.create({
        subtotalMinor: 28_500,
        discountMinor: 2_850,
        taxMinor: 0,
        shippingMinor: 5_000,
        totalMinor: 30_650,
        currency: "EGP",
        discounts: [{ ...entry, amountMinor }],
      }),
    });
    expect(entries(order)[0]?.custom).toEqual(entry.custom);
    expect(customDiscountOf(order)).toBeNull();
    expect(amounts(order)).toEqual({ discount: 2_850, total: 30_650, lines: [2_500, 350] });

    apply(order, { discount: fixed(1_000) });
    expect(amounts(order)).toMatchObject({ discount: 3_850, total: 29_650 });
    expect(customDiscountOf(order)).toEqual({ ...fixed(1_000), amountMinor: 1_000 });
  });
});

describe("edits that change one thing", () => {
  const marked = (terms = percent(10)) => apply(goods(), { discount: terms });

  it.each<[string, Change, number, number]>([
    ["raise", { set: [[2, 4]] }, 8_200, 78_800],
    ["add", { add: [added(3, snapshotOf("cap", 2_000))] }, 8_050, 77_450],
    ["fee only", { fee: 7_000 }, 7_850, 77_650],
    ["reason only", { discount: percent(10, "Loyal") }, 7_850, 75_650],
    ["value only", { discount: percent(20) }, 15_700, 67_800],
    ["type only", { discount: fixed(10) }, 10, 83_490],
  ])("%s", (_name, change, discount, total) => {
    expect(amounts(apply(marked(), change))).toMatchObject({ discount, total });
  });

  it("a reason-only change renames the entry", () => {
    const order = apply(marked(), { discount: percent(10, "Loyal") });
    expect(entries(order)).toHaveLength(1);
    expect(entries(order)[0]).toMatchObject({ title: "Loyal", custom: { reason: "Loyal" } });
  });

  it.each([percent(10), percent(33, "r"), fixed(1), fixed(10_000_000)])(
    "asking for the terms already there changes nothing (%j)",
    (terms) => {
      const order = marked(terms);
      const next = work(order, { discount: terms });
      expect(next.items.map((item) => item.discountMinor)).toEqual(amounts(order).lines);
      expect(next.totals).toEqual(order.totals);
      expect(work(order, {}).totals).toEqual(order.totals);
    },
  );
});

describe("shares", () => {
  const penny = (n: number) => orderEditLine(n, snapshotOf(`p${n}`, 33), 1, 0);

  it("a remainder goes to the lowest order line id, not to the first in the array", () => {
    const order = editableOrder([penny(3), penny(1), penny(2)]);
    const next = work(order, { discount: percent(1) });
    expect(next.items.map((item) => [item.id.toString(), item.discountMinor])).toEqual([
      [id(3), 0],
      [id(1), 1],
      [id(2), 0],
    ]);
    expect(next.custom).toMatchObject({ amountMinor: 1, lines: { [id(1)]: 1 } });
    expect(next.custom?.lines).toEqual({ [id(1)]: 1 });
  });

  it("goes by what is left of each line, not by its price", () => {
    const order = editableOrder([
      orderEditLine(1, snapshotOf("a", 1_000), 1, 900),
      orderEditLine(2, snapshotOf("b", 1_000), 1, 0),
    ]);
    const next = work(order, { discount: fixed(110) });
    expect(next.items.map((item) => item.discountMinor)).toEqual([910, 100]);
  });

  it("a free line takes none of it", () => {
    const order = editableOrder([
      orderEditLine(1, snapshotOf("gift", 0), 1, 0),
      orderEditLine(2, TRAIN, 1, 0),
    ]);
    const next = work(order, { discount: percent(50) });
    expect(next.items.map((item) => item.discountMinor)).toEqual([0, 12_500]);
    expect(next.custom?.lines).toEqual({ [id(2)]: 12_500 });
  });

  it("a discount that comes to nothing leaves no entry", () => {
    const order = editableOrder([orderEditLine(1, snapshotOf("a", 40), 1, 0)]);
    const next = work(order, { discount: percent(1) });
    expect(next.custom).toBeNull();
    expect(next.totals).not.toBe("TOTAL_OUT_OF_RANGE");
    expect((next.totals as OrderTotalsSnapshot).discounts).toEqual([]);
  });

  it("holds at the column's limit and over 100 lines", () => {
    const dear = editableOrder([orderEditLine(1, snapshotOf("car", 2_147_483_647), 1, 0)]);
    expect(work(dear, { discount: percent(100), fee: 1 }).totals).toMatchObject({
      discountMinor: 2_147_483_647,
      totalMinor: 1,
    });
    expect(work(dear, { discount: fixed(10_000_000) }).totals).toMatchObject({
      discountMinor: 10_000_000,
      totalMinor: 2_137_483_647,
    });
    const many = editableOrder(
      Array.from({ length: 100 }, (_, i) => orderEditLine(i + 1, snapshotOf(`p${i}`, 101), 1, 0)),
    );
    const next = work(many, { discount: percent(7) });
    expect(next.items.reduce((sum, item) => sum + (item.discountMinor ?? 0), 0)).toBe(707);
    expect(Object.keys(next.custom?.lines ?? {})).toHaveLength(100);
  });
});

describe("any order", () => {
  /** A small seeded generator: the same orders in every run. */
  function random(seed: number) {
    let state = seed;
    return (below: number): number => {
      state = (state * 48_271) % 2_147_483_647;
      return state % below;
    };
  }

  function anyOrder(next: ReturnType<typeof random>) {
    const count = 1 + next(6);
    const items = Array.from({ length: count }, (_, i) => {
      const price = next(4) === 0 ? next(3) * 33 : next(100_000);
      const quantity = 1 + next(5);
      const kept = next(3) === 0 ? next(price * quantity + 1) : 0;
      return orderEditLine(i + 1, snapshotOf(`p${i}`, price), quantity, kept);
    });
    const discountMinor = items.reduce((sum, item) => sum + (item.discountMinor ?? 0), 0);
    return editableOrder(items, {
      shippingMinor: 1 + next(10_000),
      ...(discountMinor === 0
        ? {}
        : { discounts: [{ title: "K", discountClass: "order", amountMinor: discountMinor }] }),
    });
  }
  const anyTerms = (next: ReturnType<typeof random>): CustomDiscountTerms =>
    next(2) === 0 ? percent(1 + next(100)) : fixed(1 + next(200_000), "r");

  it("lines stay within their price, everything adds up, and the same terms change nothing", () => {
    const next = random(20_261_226);
    for (let run = 0; run < 400; run += 1) {
      const order = anyOrder(next);
      for (let step = 0; step < 4; step += 1) {
        const lines = order.items.map((item, index) => {
          const n = Number(item.id.toString().slice(-12));
          return [n, index > 0 && next(5) === 0 ? 0 : 1 + next(6)] as const;
        });
        const roll = next(4);
        const change: Change = {
          set: next(2) === 0 ? lines : [],
          ...(roll === 0 ? { discount: null } : roll === 1 ? {} : { discount: anyTerms(next) }),
        };
        const worked = work(order, change);
        if (worked.totals === "TOTAL_OUT_OF_RANGE") continue;
        // `applyEdit` refuses lines that do not make the subtotal or the discount.
        order.applyEdit({ items: worked.items, totals: worked.totals });
        let sum = 0;
        for (const item of order.items) {
          const discount = item.discountMinor ?? -1;
          expect(discount).toBeGreaterThanOrEqual(0);
          expect(discount).toBeLessThanOrEqual(item.lineTotal.amountMinor);
          sum += discount;
        }
        expect(sum).toBe(order.totals?.discountMinor);
        expect(entries(order).reduce((all, entry) => all + entry.amountMinor, 0)).toBe(sum);
        const present = customDiscountOf(order);
        expect(present?.amountMinor ?? 0).toBe(worked.custom?.amountMinor ?? 0);
        const again = work(order, {
          discount:
            present === null
              ? null
              : { valueType: present.valueType, value: present.value, reason: present.reason },
        });
        expect(again.items.map((item) => item.discountMinor)).toEqual(amounts(order).lines);
        expect(again.totals).toEqual(order.totals);
      }
    }
  });
});

describe("the terms", () => {
  it.each([
    fixed(1),
    fixed(10_000_000),
    percent(1),
    percent(100),
    fixed(1, "x".repeat(255)),
    fixed(1, "😀".repeat(255)),
  ])("accepts %j", (terms) => {
    expect(isCustomDiscountTerms(terms)).toBe(true);
  });

  it.each([
    fixed(0),
    fixed(10_000_001),
    fixed(1.5),
    percent(0),
    percent(101),
    percent(0.5),
    fixed(1, ""),
    fixed(1, " a"),
    fixed(1, "x".repeat(256)),
    { valueType: "other", value: 1, reason: null },
    { valueType: "fixed", value: "1", reason: null },
    { valueType: "fixed", value: 1 },
    null,
    "fixed",
  ])("refuses %j", (terms) => {
    expect(isCustomDiscountTerms(terms)).toBe(false);
  });

  it("an edit is never worked out with terms that are refused", () => {
    expect(() => work(goods(), { discount: percent(101) })).toThrow(/custom discount/i);
  });

  it("are the same only with the same type, value and reason", () => {
    expect(sameCustomDiscountTerms(null, null)).toBe(true);
    expect(sameCustomDiscountTerms(percent(1), percent(1))).toBe(true);
    for (const other of [null, percent(2), fixed(1), percent(1, "r")]) {
      expect(sameCustomDiscountTerms(percent(1), other)).toBe(false);
    }
  });
});
