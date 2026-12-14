import { describe, expect, it } from "vitest";
import { factLine, LINE_A, LINE_B, partialFacts, untouchedFacts } from "./test-fixtures";
import {
  isWholeOrderRequest,
  isWholeRemainingRequest,
  remainingLinesOf,
} from "./remaining-request";

describe("remainingLinesOf — the server's numbers, selected not computed", () => {
  it("keeps exact lines with a positive remaining and prints that number untouched", () => {
    expect(
      remainingLinesOf(partialFacts()).map((l) => [l.orderItemRef, l.remainingToAllocate]),
    ).toEqual([
      ["a", 3],
      ["b", 2],
    ]);
  });

  it("drops a fully allocated line, an unknown line (null remaining) and an anomalous line", () => {
    const facts = untouchedFacts({
      lines: [
        factLine(LINE_A, { remainingToAllocate: 0, allocatedUnits: 5 }),
        factLine(LINE_B, { remainingToAllocate: null, state: "unknown" }),
        factLine({ ...LINE_B, id: "c" }, { remainingToAllocate: 2, state: "anomalous" }),
      ],
    });
    expect(remainingLinesOf(facts)).toEqual([]);
  });
});

describe("isWholeRemainingRequest", () => {
  const facts = partialFacts();
  const line = (orderItemRef: string, quantity: number) => ({
    productRef: `product-${orderItemRef}`,
    quantity,
    orderItemRef,
  });

  it("is true only for every remaining line at exactly its remaining quantity", () => {
    expect(isWholeRemainingRequest([line("a", 3), line("b", 2)], facts)).toBe(true);
    expect(isWholeRemainingRequest([line("b", 2), line("a", 3)], facts)).toBe(true);
  });

  it("is false for a subset, an over-ask, a duplicate, an extra line or a ref-less line", () => {
    expect(isWholeRemainingRequest([line("a", 3)], facts)).toBe(false);
    expect(isWholeRemainingRequest([line("a", 5), line("b", 2)], facts)).toBe(false);
    expect(isWholeRemainingRequest([line("a", 2), line("b", 2)], facts)).toBe(false);
    expect(isWholeRemainingRequest([line("a", 3), line("a", 3)], facts)).toBe(false);
    expect(isWholeRemainingRequest([line("a", 3), line("b", 2), line("z", 1)], facts)).toBe(false);
    expect(
      isWholeRemainingRequest([{ productRef: "product-a", quantity: 3 }, line("b", 2)], facts),
    ).toBe(false);
  });
});

describe("isWholeOrderRequest — the old API's only create", () => {
  const items = [LINE_A, LINE_B];
  const line = (orderItemRef: string, quantity: number) => ({
    productRef: `product-${orderItemRef}`,
    quantity,
    orderItemRef,
  });

  it("is true for every ordered line at its ordered quantity", () => {
    expect(isWholeOrderRequest([line("a", 5), line("b", 2)], items)).toBe(true);
  });

  it("is false for a subset, a different quantity, a duplicate, an unknown line or no lines", () => {
    expect(isWholeOrderRequest([line("a", 5)], items)).toBe(false);
    expect(isWholeOrderRequest([line("a", 4), line("b", 2)], items)).toBe(false);
    expect(isWholeOrderRequest([line("a", 5), line("a", 5)], items)).toBe(false);
    expect(isWholeOrderRequest([line("a", 5), line("z", 2)], items)).toBe(false);
    expect(isWholeOrderRequest([], [])).toBe(false);
  });
});
