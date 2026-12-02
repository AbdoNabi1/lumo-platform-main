import { describe, expect, it } from "vitest";
import { decodeOpeningStock, encodeOpeningStock } from "./opening-stock";

describe("opening stock in the address", () => {
  it("round-trips a refused quantity per location, and one without a location", () => {
    expect.hasAssertions();
    const lines = [
      { locationId: "w2", quantity: 3 },
      { locationId: null, quantity: 12 },
    ];

    expect(decodeOpeningStock(encodeOpeningStock(lines))).toEqual(lines);
  });

  it.each([
    ["nothing", undefined],
    ["blank", ""],
    ["no quantity", "w1"],
    ["a fraction", "w1:2.5"],
    ["a negative", "w1:-4"],
    ["letters", "w1:abc"],
    ["an unsafe number", "w1:99999999999999999999"],
    ["a broken escape", "%E0%A4%A:3"],
  ])("drops %s", (_label, raw) => {
    expect.hasAssertions();
    expect(decodeOpeningStock(raw)).toEqual([]);
  });

  it("keeps the good lines around a bad one, once per location", () => {
    expect.hasAssertions();
    expect(decodeOpeningStock("w1:5,w2:x,w1:9,:4")).toEqual([
      { locationId: "w1", quantity: 5 },
      { locationId: null, quantity: 4 },
    ]);
  });
});
