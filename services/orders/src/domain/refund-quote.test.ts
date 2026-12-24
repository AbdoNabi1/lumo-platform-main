import { describe, expect, it } from "vitest";
import { netLineAmounts, unitsAmount, type QuoteLine, type QuoteTotals } from "./refund-quote";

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
