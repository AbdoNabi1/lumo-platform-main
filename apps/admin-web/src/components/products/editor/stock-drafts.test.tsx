import { describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { StockLineResult } from "@/lib/api/mutation";
import {
  deleteUntouchedQuantities,
  identityOfLine,
  isQuantityField,
  parseStockIdentity,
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

  it("takes an identity apart again, whatever a row key holds", () => {
    expect.hasAssertions();
    expect(parseStockIdentity(single)).toEqual({
      scope: "single",
      subject: "v1",
      locationId: "w1",
    });
    expect(parseStockIdentity(lone)).toEqual({ scope: "single", subject: "v1", locationId: null });
    expect(parseStockIdentity(stockIdentity("row", "a@b|Size=S", "w2"))).toEqual({
      scope: "row",
      subject: "a@b|Size=S",
      locationId: "w2",
    });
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
    // the lone input still on the page reads the moved draft until the page shows w9's own input
    expect(result.current.canonical(lone)).toBe(moved);
    expect(result.current.value(lone, "0")).toBe("4");
    expect(result.current.touched(lone)).toBe(true);
    expect(result.current.touchedIdentities).toEqual([moved]);
  });

  it("types into the moved draft, not a second one, through the lone identity", () => {
    expect.hasAssertions();
    const { result } = renderHook(() => useStockDrafts());
    act(() => result.current.type(lone, "4", "0"));
    act(() =>
      result.current.apply(
        [line({ field: "available", locationId: "w9", value: 4, outcome: "notAttempted" })],
        new Map([["available", { identity: lone, text: "4" }]]),
      ),
    );
    act(() => result.current.type(lone, "6", "0"));
    expect(result.current.touchedIdentities).toEqual([stockIdentity("single", "v1", "w9")]);
    expect(result.current.value(lone, "0")).toBe("6");
  });

  it("keeps a draft typed back to its baseline while a save carries it, then measures it against the saved value (F2)", () => {
    expect.hasAssertions();
    const { result } = renderHook(() => useStockDrafts());
    const sent = new Map([["available-w1", { identity: single, text: "7" }]]);
    act(() => result.current.type(single, "7", "5"));
    act(() => result.current.begin(sent));
    act(() => result.current.type(single, "5", "5"));
    expect(result.current.value(single, "5")).toBe("5");

    act(() => result.current.apply([line({ value: 7, available: 7 })], sent));

    expect(result.current.touched(single)).toBe(true);
    expect(result.current.value(single, "7")).toBe("5");
  });

  it("forgets a draft typed back to its baseline when the save that carried it was refused (F2)", () => {
    expect.hasAssertions();
    const { result } = renderHook(() => useStockDrafts());
    const sent = new Map([["available-w1", { identity: single, text: "7" }]]);
    act(() => result.current.type(single, "7", "5"));
    act(() => result.current.begin(sent));
    act(() => result.current.type(single, "5", "5"));

    act(() => result.current.apply([line({ value: 7, outcome: "refused" })], sent, {}));

    expect(result.current.touched(single)).toBe(false);
    expect(result.current.value(single, "9")).toBe("9");
  });

  it("follows the server again once typed back to a baseline the server has left (F7)", () => {
    expect.hasAssertions();
    const { result } = renderHook(() => useStockDrafts());
    act(() => result.current.type(single, "7", "5"));

    act(() => result.current.type(single, "5", "9"));

    expect(result.current.touched(single)).toBe(false);
    expect(result.current.value(single, "9")).toBe("9");
  });

  it("keeps a refusal with its draft across the save of another line, and clears it with its own (F5)", () => {
    expect.hasAssertions();
    const other = stockIdentity("single", "v1", "w2");
    const { result } = renderHook(() => useStockDrafts());
    act(() => result.current.type(single, "7", "5"));
    act(() =>
      result.current.apply(
        [line({ value: 7, outcome: "refused" })],
        new Map([["available-w1", { identity: single, text: "7" }]]),
        { "available-w1": "Not saved" },
      ),
    );
    expect(result.current.error(single)).toBe("Not saved");

    act(() => result.current.type(other, "3", "0"));
    act(() =>
      result.current.apply(
        [line({ field: "available-w2", locationId: "w2", value: 3, available: 3 })],
        new Map([["available-w2", { identity: other, text: "3" }]]),
      ),
    );

    expect(result.current.error(single)).toBe("Not saved");
    expect(result.current.touched(single)).toBe(true);

    act(() =>
      result.current.apply(
        [line({ value: 7, available: 7 })],
        new Map([["available-w1", { identity: single, text: "7" }]]),
      ),
    );
    expect(result.current.error(single)).toBeUndefined();
    expect(result.current.touched(single)).toBe(false);
  });

  it("keeps a refusal when a later save fails unrelated validation without attempting stock, until a stock save resolves it (F5)", () => {
    expect.hasAssertions();
    const sent = new Map([["available-w1", { identity: single, text: "7" }]]);
    const { result } = renderHook(() => useStockDrafts());
    act(() => result.current.type(single, "7", "5"));
    act(() => result.current.begin(sent));
    act(() =>
      result.current.apply([line({ value: 7, outcome: "refused" })], sent, {
        "available-w1": "Stock could not be saved",
      }),
    );
    expect(result.current.error(single)).toBe("Stock could not be saved");

    // The same quantity is sent again, but the action rejects the title before any stock write:
    // no line for the identity, only an unrelated field error.
    act(() => result.current.begin(sent));
    act(() => result.current.apply([], sent, { title: "Title is required" }));

    expect(result.current.value(single, "5")).toBe("7");
    expect(result.current.touched(single)).toBe(true);
    expect(result.current.error(single)).toBe("Stock could not be saved");

    // A save that actually attempts the identity and succeeds resolves it.
    act(() => result.current.begin(sent));
    act(() => result.current.apply([line({ value: 7, available: 7 })], sent));
    expect(result.current.error(single)).toBeUndefined();
    expect(result.current.touched(single)).toBe(false);
  });

  it("drops a refusal's message when its draft is changed (F5)", () => {
    expect.hasAssertions();
    const sent = new Map([["available-w1", { identity: single, text: "7" }]]);
    const { result } = renderHook(() => useStockDrafts());
    act(() => result.current.type(single, "7", "5"));
    act(() =>
      result.current.apply([line({ value: 7, outcome: "refused" })], sent, {
        "available-w1": "Stock could not be saved",
      }),
    );
    act(() => result.current.type(single, "7", "5"));
    expect(result.current.error(single)).toBe("Stock could not be saved");

    act(() => result.current.type(single, "8", "5"));
    expect(result.current.error(single)).toBeUndefined();
    expect(result.current.touched(single)).toBe(true);
  });

  it("maps a rejected number to the identity it was posted for, never to a position (F5)", () => {
    expect.hasAssertions();
    const row = stockIdentity("row", "Size=M", "w1");
    const { result } = renderHook(() => useStockDrafts());
    act(() => result.current.type(row, "2.5", "6"));

    act(() =>
      result.current.apply([], new Map([["row-1-available", { identity: row, text: "2.5" }]]), {
        "row-1-available": "Invalid",
      }),
    );

    expect(result.current.error(row)).toBe("Invalid");
    expect(result.current.error(stockIdentity("row", "Size=S", "w1"))).toBeUndefined();
  });
});
