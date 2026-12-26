import { describe, expect, it } from "vitest";
import { fromGrams, toGrams } from "./weight";

describe("toGrams", () => {
  it.each([
    ["250", "g", 250],
    ["1.5", "kg", 1500],
    ["0.001", "kg", 1],
    ["1", "lb", 454],
    ["2", "oz", 57],
    ["١٫٥", "kg", 1500],
    ["1,250", "g", 1250],
    ["1,250.5", "kg", 1250500],
    ["١٬٢٥٠", "g", 1250],
    ["۱٫۵", "kg", 1500],
  ] as const)("reads %s %s as %i grams", (text, unit, grams) => {
    expect(toGrams(text, unit)).toBe(grams);
  });

  // A decimal comma read as grouping would turn 1.5 kg into 15 kg.
  it.each(["", "abc", "-1", "1.2.3", "1e3", "1,5", "١,٥", "0,500", "1 5"])("rejects %j", (text) => {
    expect(toGrams(text, "kg")).toBeNull();
  });
});

/** kg, lb and oz take three decimals, so "1,500" may be one and a half: refused, not guessed. */
describe("toGrams — a single group", () => {
  it.each(["1,500", "1 500", "1٬500", "١٬٥٠٠", "١,٥٠٠", "۱٬۵۰۰"])(
    "refuses %s in kg, lb and oz",
    (text) => {
      for (const unit of ["kg", "lb", "oz"] as const) {
        expect(toGrams(text, unit), unit).toBeNull();
      }
    },
  );

  it.each([
    ["1500", "kg", 1500000],
    ["1.500", "kg", 1500],
    ["1,500.0", "kg", 1500000],
    ["1,500,000", "kg", 1500000000],
    ["1,500", "g", 1500],
    ["١٬٥٠٠", "g", 1500],
  ] as const)("still reads %s %s as %i grams", (text, unit, grams) => {
    expect(toGrams(text, unit)).toBe(grams);
  });
});

describe("fromGrams", () => {
  it.each([
    [250, "g", "250"],
    [1500, "kg", "1.5"],
    [2000, "kg", "2"],
    [1, "kg", "0.001"],
    [454, "lb", "1.001"],
    [57, "oz", "2.011"],
  ] as const)("shows %i g in %s as %s", (grams, unit, text) => {
    expect(fromGrams(grams, unit)).toBe(text);
  });

  it("is blank for no weight", () => {
    expect(fromGrams(null, "kg")).toBe("");
  });

  it("round-trips every whole gram through each unit, so saving an unchanged form changes nothing", () => {
    for (const unit of ["g", "kg", "lb", "oz"] as const) {
      for (const grams of [0, 1, 7, 28, 29, 250, 251, 453, 454, 999, 1000, 1234, 99_999]) {
        expect(toGrams(fromGrams(grams, unit), unit)).toBe(grams);
      }
    }
  });
});
