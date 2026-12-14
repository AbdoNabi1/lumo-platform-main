import { describe, expect, it } from "vitest";
import { parseShipmentItems } from "./templated-email-provider";

/** The stored shape is EXACTLY `JSON.stringify({ lines: [{ name, variantTitle, quantity }], more })`. */
describe("parseShipmentItems (shipment_items_json)", () => {
  it("reads the exact shape the fulfilment adapter writes", () => {
    expect.hasAssertions();
    const raw = JSON.stringify({
      lines: [
        { name: "Wagon", variantTitle: "Red", quantity: 2 },
        { name: "Scarf", variantTitle: null, quantity: 1 },
      ],
      more: 3,
    });
    expect(parseShipmentItems(raw)).toEqual({
      lines: [
        { name: "Wagon", variantTitle: "Red", quantity: 2 },
        { name: "Scarf", variantTitle: null, quantity: 1 },
      ],
      more: 3,
    });
  });

  it("is undefined for anything that is not that object: missing, malformed, no lines array, a bare array", () => {
    expect.hasAssertions();
    expect(parseShipmentItems(undefined)).toBeUndefined();
    expect(parseShipmentItems("")).toBeUndefined();
    expect(parseShipmentItems("{nope")).toBeUndefined();
    expect(parseShipmentItems(JSON.stringify({ more: 1 }))).toBeUndefined();
    expect(parseShipmentItems(JSON.stringify({ lines: "x", more: 1 }))).toBeUndefined();
    expect(parseShipmentItems(JSON.stringify([{ name: "Wagon", quantity: 2 }]))).toBeUndefined();
    expect(parseShipmentItems("null")).toBeUndefined();
  });

  it("drops an unusable line and counts it in `more` (an unnamed or non-positive item is never listed)", () => {
    expect.hasAssertions();
    const raw = JSON.stringify({
      lines: [
        { name: "Wagon", variantTitle: null, quantity: 2 },
        { name: "", variantTitle: null, quantity: 1 },
        { name: "Scarf", variantTitle: null, quantity: 0 },
        { name: "Hat", variantTitle: null, quantity: 1.5 },
        { name: "Cap", variantTitle: null, quantity: "2" },
        null,
        "oops",
      ],
      more: 1,
    });
    expect(parseShipmentItems(raw)).toEqual({
      lines: [{ name: "Wagon", variantTitle: null, quantity: 2 }],
      more: 7,
    });
  });

  it("caps the list at 50 lines and 200 characters per name; the rest is counted, never silently lost", () => {
    expect.hasAssertions();
    const lines = Array.from({ length: 52 }, (_, index) => ({
      name: index === 0 ? "x".repeat(300) : `Item ${index}`,
      variantTitle: index === 0 ? "v".repeat(300) : null,
      quantity: 1,
    }));
    const parsed = parseShipmentItems(JSON.stringify({ lines, more: 0 }));
    expect(parsed?.lines).toHaveLength(50);
    expect(parsed?.lines[0]?.name).toHaveLength(200);
    expect(parsed?.lines[0]?.variantTitle).toHaveLength(200);
    expect(parsed?.more).toBe(2);
  });

  it("ignores a hostile `more` (negative, fractional, text)", () => {
    expect.hasAssertions();
    for (const more of [-3, 1.5, "9", null]) {
      expect(parseShipmentItems(JSON.stringify({ lines: [], more }))).toEqual({
        lines: [],
        more: 0,
      });
    }
  });
});
