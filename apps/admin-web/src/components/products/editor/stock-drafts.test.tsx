import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { StockLineResult } from "@/lib/api/mutation";
import {
  deleteUntouchedQuantities,
  identityOfLine,
  isQuantityField,
  refusedMessage,
  stockIdentity,
  useStockDrafts,
} from "./stock-drafts";

const single = stockIdentity("single", "v1", "w1");
const lone = stockIdentity("single", "v1", null);

const line = (overrides: Partial<StockLineResult> = {}): StockLineResult => ({
  field: "available-w1",
  variantId: "v1",
  rowKey: null,
  locationId: "w1",
  value: 5,
  outcome: "saved",
  available: 5,
  ...overrides,
});

describe("quantity fields", () => {
  it.each(["available", "available-w1", "available-00000000-0000-4000-8000-000000000001"])(
    "%s is a quantity",
    (name) => {
      expect.hasAssertions();
      expect(isQuantityField(name)).toBe(true);
    },
  );

  it.each(["row-0-available", "row-12-available"])("%s is a quantity", (name) => {
    expect.hasAssertions();
    expect(isQuantityField(name)).toBe(true);
  });

  it.each(["row-0-key", "row-0-price", "stockLocationId", "tracksInventory", "title", "sku"])(
    "%s is not",
    (name) => {
      expect.hasAssertions();
      expect(isQuantityField(name)).toBe(false);
    },
  );

  it("drops only the untouched quantities from the form data", () => {
    expect.hasAssertions();
    const data = new FormData();
    for (const [name, value] of [
      ["title", "Bear"],
      ["tracksInventory", "on"],
      ["available", "1"],
      ["available-w1", "2"],
      ["row-0-key", "Size=S"],
      ["row-0-price", "150"],
      ["row-0-available", "3"],
      ["row-1-available", "4"],
      ["stockLocationId", "w1"],
    ] as const) {
      data.append(name, value);
    }

    deleteUntouchedQuantities(data, new Set(["row-1-available"]));

    expect(Array.from(data.keys())).toEqual([
      "title",
      "tracksInventory",
      "row-0-key",
      "row-0-price",
      "row-1-available",
      "stockLocationId",
    ]);
  });
});

describe("line identity", () => {
  it("is the variant and location for the single card, the row key and location for the table", () => {
    expect.hasAssertions();
    expect(identityOfLine(line())).toBe(single);
    expect(identityOfLine(line({ rowKey: "Size=S" }))).toBe(stockIdentity("row", "Size=S", "w1"));
    expect(identityOfLine(line({ locationId: null }))).toBe(lone);
    expect(identityOfLine(line({ variantId: null }))).toBeNull();
  });

  it("finds the message of a refused line by its target, never by a position", () => {
    expect.hasAssertions();
    const lines = [
      line({ field: "row-1-available", rowKey: "Size=M", outcome: "refused" }),
      line({ field: "row-0-available", rowKey: "Size=S" }),
    ];
    const errors = { "row-1-available": "Not saved" };

    expect(refusedMessage(lines, errors, stockIdentity("row", "Size=M", "w1"))).toBe("Not saved");
    expect(refusedMessage(lines, errors, stockIdentity("row", "Size=S", "w1"))).toBeUndefined();
    expect(refusedMessage(undefined, errors, stockIdentity("row", "Size=M", "w1"))).toBeUndefined();
  });
});

describe("useStockDrafts", () => {
  it("shows the server's value until something is typed, and keeps the draft after", () => {
    expect.hasAssertions();
    const { result } = renderHook(() => useStockDrafts());
    expect(result.current.value(single, "5")).toBe("5");
    expect(result.current.touched(single)).toBe(false);

    act(() => result.current.type(single, "7", "5"));
    expect(result.current.value(single, "9")).toBe("7");
    expect(result.current.touched(single)).toBe(true);
  });

  it("typing back to the value it started from untouches it", () => {
    expect.hasAssertions();
    const { result } = renderHook(() => useStockDrafts());

    act(() => result.current.type(single, "7", "5"));
    act(() => result.current.type(single, "5", "5"));

    expect(result.current.touched(single)).toBe(false);
    expect(result.current.value(single, "9")).toBe("9");
  });

  it("adopts a saved line whose draft is unchanged since the submit", () => {
    expect.hasAssertions();
    const { result } = renderHook(() => useStockDrafts());
    act(() => result.current.type(single, "7", "5"));

    act(() =>
      result.current.apply(
        [line({ value: 7, available: 7 })],
        new Map([["available-w1", { identity: single, text: "7" }]]),
      ),
    );

    expect(result.current.touched(single)).toBe(false);
    expect(result.current.value(single, "7")).toBe("7");
    expect(result.current.value(single, "8")).toBe("8");
  });

  it("keeps a draft typed over while the save ran, measured against what was saved", () => {
    expect.hasAssertions();
    const { result } = renderHook(() => useStockDrafts());
    act(() => result.current.type(single, "7", "5"));
    act(() => result.current.type(single, "8", "5"));

    act(() =>
      result.current.apply(
        [line({ value: 7, available: 7 })],
        new Map([["available-w1", { identity: single, text: "7" }]]),
      ),
    );

    expect(result.current.value(single, "7")).toBe("8");
    expect(result.current.touched(single)).toBe(true);
  });

  it("keeps a refused line's draft touched", () => {
    expect.hasAssertions();
    const { result } = renderHook(() => useStockDrafts());
    act(() => result.current.type(single, "7", "5"));

    act(() =>
      result.current.apply(
        [line({ value: 7, outcome: "refused" })],
        new Map([["available-w1", { identity: single, text: "7" }]]),
      ),
    );

    expect(result.current.touched(single)).toBe(true);
    expect(result.current.value(single, "5")).toBe("7");
  });

  it("moves the lone quantity's draft to the location the save registered", () => {
    expect.hasAssertions();
    const { result } = renderHook(() => useStockDrafts());
    act(() => result.current.type(lone, "4", "0"));

    act(() =>
      result.current.apply(
        [line({ field: "available", locationId: "w9", value: 4, outcome: "refused" })],
        new Map([["available", { identity: lone, text: "4" }]]),
      ),
    );

    const moved = stockIdentity("single", "v1", "w9");
    expect(result.current.value(moved, "0")).toBe("4");
    expect(result.current.touched(moved)).toBe(true);
    expect(result.current.touched(lone)).toBe(false);
  });
});
