import { describe, expect, it } from "vitest";
import {
  netLineAmounts,
  recordedLineDiscounts,
  unitsAmount,
  type QuoteLine,
  type QuoteTotals,
} from "./refund-quote";

const TOTALS: QuoteTotals = {
  discountMinor: 0,
  taxMinor: 0,
  taxIncluded: false,
  shippingMinor: 0,
  shippingDiscountMinor: 0,
};
const line = (orderItemId: string, unitPriceMinor: number, quantity: number): QuoteLine => ({
  orderItemId,
  unitPriceMinor,
  quantity,
});
const net = (lines: readonly QuoteLine[], totals: Partial<QuoteTotals> = {}) =>
  Object.fromEntries(netLineAmounts(lines, { ...TOTALS, ...totals }));
const sum = (amounts: Record<string, number>) => Object.values(amounts).reduce((a, b) => a + b, 0);

describe("netLineAmounts", () => {
  it("no discount and no tax: price times quantity", () => {
    expect(net([line("a", 25_000, 2), line("b", 9_000, 1)])).toEqual({ a: 50_000, b: 9_000 });
  });

  it("shares an order discount in proportion (tee 2 x 250, cap 90, 10%)", () => {
    expect(net([line("a", 25_000, 2), line("b", 9_000, 1)], { discountMinor: 5_900 })).toEqual({
      a: 45_000,
      b: 8_100,
    });
  });

  it("the odd unit goes to the earlier line, and tax follows the discounted amounts", () => {
    const lines = [line("a", 3_333, 1), line("b", 3_333, 1), line("c", 3_333, 1)];
    expect(net(lines, { discountMinor: 100, taxMinor: 1_386 })).toEqual({
      a: 3_761,
      b: 3_762,
      c: 3_762,
    });
  });

  it("a line the discount made free takes no share of the tax", () => {
    const lines = [line("a", 1, 1), line("b", 1, 1), line("c", 1, 1)];
    expect(net(lines, { discountMinor: 1, taxMinor: 2 })).toEqual({ a: 0, b: 2, c: 2 });
  });

  it("a tax already inside the prices is not added again", () => {
    expect(net([line("a", 11_400, 1)], { taxMinor: 1_400, taxIncluded: true })).toEqual({
      a: 11_400,
    });
  });

  it("does not depend on the order the lines are read in", () => {
    const lines = [line("c", 3_333, 1), line("a", 3_333, 1), line("b", 3_333, 1)];
    expect(net(lines, { discountMinor: 100 })).toEqual({ a: 3_299, b: 3_300, c: 3_300 });
    expect(net([...lines].reverse(), { discountMinor: 100 })).toEqual({
      a: 3_299,
      b: 3_300,
      c: 3_300,
    });
  });

  it.each([
    ["zero-decimal amounts", [line("a", 500, 3), line("b", 80, 7)], 333, 171],
    ["large amounts", [line("a", 2_000_000_000, 1), line("b", 147_483_647, 1)], 999_999_999, 7],
    ["a free line beside a paid one", [line("a", 0, 4), line("b", 700, 1)], 99, 13],
  ])("%s: the lines add up to exactly what was paid for them", (_name, lines, discount, tax) => {
    const amounts = net(lines, { discountMinor: discount, taxMinor: tax });
    const gross = lines.reduce((total, one) => total + one.unitPriceMinor * one.quantity, 0);
    expect(sum(amounts)).toBe(gross - discount + tax);
    expect(
      Object.values(amounts).every((amount) => Number.isSafeInteger(amount) && amount >= 0),
    ).toBe(true);
  });

  it("an order made free by its discount suggests nothing, never a negative amount", () => {
    expect(net([line("a", 500, 1), line("b", 300, 1)], { discountMinor: 5_000 })).toEqual({
      a: 0,
      b: 0,
    });
  });

  it("no lines", () => {
    expect(net([], { discountMinor: 10, taxMinor: 3 })).toEqual({});
  });
});

describe("unitsAmount", () => {
  it("one unit at a time adds up to the whole line", () => {
    const parts = [0, 1, 2].map((done) => unitsAmount(9_899, 3, done, 1));
    expect(parts).toEqual([3_299, 3_300, 3_300]);
    expect(unitsAmount(9_899, 3, 0, 3)).toBe(9_899);
    expect(unitsAmount(9_899, 3, 1, 2)).toBe(6_600);
  });

  it("stays exact for amounts whose product is past 2^53", () => {
    expect(unitsAmount(2_147_483_647, 2_000_000_000, 0, 1_999_999_999)).toBe(2_147_483_645);
  });

  it.each([
    ["more than is left", 3, 2, 2],
    ["zero", 3, 0, 0],
    ["a fraction", 3, 0, 1.5],
    ["a negative count already refunded", 3, -1, 1],
  ])("refuses %s", (_name, ordered, already, quantity) => {
    expect(() => unitsAmount(900, ordered, already, quantity)).toThrow(RangeError);
  });
});

const discounted = (
  orderItemId: string,
  unitPriceMinor: number,
  discountMinor: number | undefined,
): QuoteLine => ({ orderItemId, unitPriceMinor, quantity: 1, discountMinor });

describe("netLineAmounts with each line's own discount", () => {
  it("a discount on one product stays on that line, in whatever order the lines are read", () => {
    const lines = [discounted("a", 50_000, 10_000), discounted("b", 50_000, 0)];
    expect(net(lines, { discountMinor: 10_000 })).toEqual({ a: 40_000, b: 50_000 });
    expect(net([...lines].reverse(), { discountMinor: 10_000 })).toEqual({ a: 40_000, b: 50_000 });
  });

  it("without a record per line the discount is shared, as before", () => {
    const lines = [line("a", 50_000, 1), line("b", 50_000, 1)];
    expect(net(lines, { discountMinor: 10_000 })).toEqual({ a: 45_000, b: 45_000 });
  });

  it.each<[string, number | undefined, number | undefined]>([
    ["one line lacks it", 10_000, undefined],
    ["they add up to less than the order's", 9_999, 0],
    ["they add up to more than the order's", 10_000, 1],
    ["one is negative although the sum is right", -1, 10_001],
    ["one is a fraction although the sum is right", 0.5, 9_999.5],
  ])("falls back to sharing when %s", (_name, a, b) => {
    const lines = [discounted("a", 50_000, a), discounted("b", 50_000, b)];
    expect(net(lines, { discountMinor: 10_000 })).toEqual({ a: 45_000, b: 45_000 });
  });

  it("falls back to sharing when one is above its line although the sum is right", () => {
    const lines = [discounted("a", 1_000, 1_001), discounted("b", 9_000, 0)];
    expect(net(lines, { discountMinor: 1_001 })).toEqual({ a: 900, b: 8_099 });
  });

  it("a tax added on top is still shared over what the lines cost after their own discounts", () => {
    const lines = [discounted("a", 1_000, 1_000), discounted("b", 9_000, 0)];
    expect(net(lines, { discountMinor: 1_000, taxMinor: 1_260 })).toEqual({ a: 0, b: 10_260 });
  });
});

describe("recordedLineDiscounts", () => {
  const two = (a: number | undefined, b: number | undefined) => [
    { unitPriceMinor: 500, quantity: 2, discountMinor: a },
    { unitPriceMinor: 300, quantity: 1, discountMinor: b },
  ];

  it("gives the discounts in the order of the lines, up to the whole line", () => {
    expect(recordedLineDiscounts(two(1_000, 0), 1_000)).toEqual([1_000, 0]);
  });

  it("an order with no discount and zeros recorded is recorded; nothing recorded is not", () => {
    expect(recordedLineDiscounts(two(0, 0), 0)).toEqual([0, 0]);
    expect(recordedLineDiscounts(two(undefined, undefined), 0)).toBeNull();
  });
});
