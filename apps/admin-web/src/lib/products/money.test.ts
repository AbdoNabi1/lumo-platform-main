import { describe, expect, it } from "vitest";
import { currencyExponent, fromMinorUnits, toMinorUnits, toWholeMinorUnits } from "./money";

/** A typed amount is grouped by thousands or not grouped at all: "10,50" is never 1050.00. */
describe("toMinorUnits — separators", () => {
  it.each([
    ["1,250", "EGP", 125000],
    ["1,250,000.75", "EGP", 125000075],
    ["1 250.5", "EGP", 125050],
    ["12,500", "JPY", 12500],
    ["1,250.125", "KWD", 1250125],
    ["١٬٢٥٠٫٥", "EGP", 125050],
    ["١,٢٥٠", "EGP", 125000],
    ["١ ٢٥٠", "JPY", 1250],
    ["١٬٢٥٠٫١٢٥", "KWD", 1250125],
    ["۱٬۲۵۰٫۵", "EGP", 125050],
    ["۱۲۵۰", "JPY", 1250],
    ["۱۰٫۵", "KWD", 10500],
    ["10.50", "EGP", 1050],
  ])("reads %s %s as %i", (text, currency, minor) => {
    expect(toMinorUnits(text, currency)).toBe(minor);
  });

  it.each([
    "10,50",
    "1,2",
    "0,5",
    "12,34,567",
    "1,250,5",
    "1,25.00",
    "1250,000",
    "1,,250",
    ",250",
    "250,",
    "0,500",
    "١٠,٥٠",
    "١٠٬٥٠",
    "۱۰,۵۰",
    "10 50",
    "10.5,000",
    "1.250,50",
  ])("refuses %s in a currency of any number of decimals", (text) => {
    for (const currency of ["JPY", "EGP", "KWD"]) {
      expect(toMinorUnits(text, currency), `${currency} ${text}`).toBeNull();
    }
    expect(toWholeMinorUnits(text), `whole ${text}`).toBeNull();
  });

  it("reads a whole number of minor units with the same grouping rule", () => {
    expect(toWholeMinorUnits(" 1,050 ")).toBe(1050);
    expect(toWholeMinorUnits("١٠٥٠")).toBe(1050);
    expect(toWholeMinorUnits("۱۰۵۰")).toBe(1050);
    expect(toWholeMinorUnits("0")).toBe(0);
    for (const bad of ["", "10.50", "-5", "5e3", "abc"]) {
      expect(toWholeMinorUnits(bad), bad).toBeNull();
    }
  });
});

/** Where three decimals are normal, "1,250" may be one and a quarter: it is refused, not guessed. */
describe("toMinorUnits — a single group in a 3-decimal currency", () => {
  it.each(["1,250", "1 250", "1٬250", "١٬٢٥٠", "١,٢٥٠", "۱٬۲۵۰", " 12,500 "])(
    "refuses %s in KWD and BHD",
    (text) => {
      expect(toMinorUnits(text, "KWD")).toBeNull();
      expect(toMinorUnits(text, "BHD")).toBeNull();
    },
  );

  it.each([
    ["1250", 1250000],
    ["1.250", 1250],
    ["1,250.500", 1250500],
    ["1 250.5", 1250500],
    ["١٬٢٥٠٫٥", 1250500],
    ["1,250,000", 1250000000],
  ])("still reads %s as %i fils", (text, minor) => {
    expect(toMinorUnits(text, "KWD")).toBe(minor);
  });

  it("keeps the grouping where the currency has 0 or 2 decimals, and in whole-number fields", () => {
    expect(toMinorUnits("1,250", "EGP")).toBe(125000);
    expect(toMinorUnits("1,250", "JPY")).toBe(1250);
    expect(toWholeMinorUnits("1,250")).toBe(1250);
  });
});

describe("money (Plan 2C-2)", () => {
  it("knows each currency's minor-unit exponent", () => {
    expect(currencyExponent("EGP")).toBe(2);
    expect(currencyExponent("USD")).toBe(2);
    expect(currencyExponent("JPY")).toBe(0);
    expect(currencyExponent("KWD")).toBe(3);
  });

  it("parses a typed amount into minor units without floating point", () => {
    expect(toMinorUnits("150", "EGP")).toBe(15000);
    expect(toMinorUnits("150.5", "EGP")).toBe(15050);
    expect(toMinorUnits("0.29", "USD")).toBe(29); // 0.29 * 100 is 28.999… in floats
    expect(toMinorUnits(" 1,250.75 ", "USD")).toBe(125075);
    expect(toMinorUnits("١٥٠٫٥", "EGP")).toBe(15050); // Arabic-Indic digits and separator
    expect(toMinorUnits("12.345", "KWD")).toBe(12345);
    expect(toMinorUnits("500", "JPY")).toBe(500);
  });

  it("rejects what is not a non-negative amount within the currency's decimals", () => {
    for (const bad of ["", "abc", "-5", "1.234", "1.2.3", "1e3", "."]) {
      expect(toMinorUnits(bad, "EGP"), bad).toBeNull();
    }
    expect(toMinorUnits("5.5", "JPY")).toBeNull();
  });

  it("formats minor units back for an input's default value", () => {
    expect(fromMinorUnits(15050, "EGP")).toBe("150.50");
    expect(fromMinorUnits(29, "USD")).toBe("0.29");
    expect(fromMinorUnits(500, "JPY")).toBe("500");
    expect(fromMinorUnits(12345, "KWD")).toBe("12.345");
  });
});
