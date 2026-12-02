import { describe, expect, it } from "vitest";
import {
  normalizeDigits,
  parseStockDelta,
  parseWholeQuantity,
  SIGNED_QUANTITY_PATTERN,
  WHOLE_QUANTITY_PATTERN,
} from "./digits";

describe("normalizeDigits", () => {
  it("maps Arabic-Indic digits to ASCII", () => {
    expect.hasAssertions();
    expect(normalizeDigits("٠١٢٣٤٥٦٧٨٩")).toBe("0123456789");
  });

  it("maps Eastern Arabic-Indic (Persian) digits to ASCII", () => {
    expect.hasAssertions();
    expect(normalizeDigits("۰۱۲۳۴۵۶۷۸۹")).toBe("0123456789");
  });

  it("trims and leaves ASCII digits and other characters as typed", () => {
    expect.hasAssertions();
    expect(normalizeDigits("  ٥ ")).toBe("5");
    expect(normalizeDigits("12")).toBe("12");
    expect(normalizeDigits("-٢.٥x")).toBe("-2.5x");
    expect(normalizeDigits("")).toBe("");
  });
});

describe("parseWholeQuantity", () => {
  it.each([
    ["5", 5],
    ["٥", 5],
    ["۵", 5],
    ["0", 0],
    ["٠", 0],
    ["007", 7],
    [" ١٢ ", 12],
  ] as const)("reads %j as %i", (raw, expected) => {
    expect.hasAssertions();
    expect(parseWholeQuantity(raw)).toBe(expected);
  });

  it.each(["", "  ", "2.5", "٢.٥", "-1", "-١", "+5", "abc", "5a", "1e3", "9007199254740993"])(
    "refuses %j",
    (raw) => {
      expect.hasAssertions();
      expect(parseWholeQuantity(raw)).toBe("invalid");
    },
  );
});

describe("parseStockDelta", () => {
  it.each([
    ["-٢", -2],
    ["+۵", 5],
    ["0", 0],
    [" ٣ ", 3],
    ["-0", -0],
    ["+0", 0],
    ["12", 12],
    ["-12", -12],
  ])("parseStockDelta(%j) → %j", (raw, expected) => {
    expect.hasAssertions();
    expect(parseStockDelta(raw)).toBe(expected);
  });

  it.each([
    "",
    "-",
    "+",
    "2.5",
    "abc",
    "--1",
    "+-1",
    "٢٫٥",
    "9007199254740993",
    "-9007199254740993",
    "1e3",
    "- 2",
    "٣-",
  ])("parseStockDelta rejects %j → invalid", (raw) => {
    expect.hasAssertions();
    expect(parseStockDelta(raw)).toBe("invalid");
  });

  it("parseWholeQuantity still rejects signs (Set to / receive)", () => {
    expect.hasAssertions();
    expect(parseWholeQuantity("-2")).toBe("invalid");
    expect(parseWholeQuantity("+5")).toBe("invalid");
    expect(parseWholeQuantity("٥")).toBe(5);
  });

  it("the input patterns accept what the parsers accept", () => {
    expect.hasAssertions();
    const whole = new RegExp(`^${WHOLE_QUANTITY_PATTERN}$`);
    const signed = new RegExp(`^${SIGNED_QUANTITY_PATTERN}$`);
    expect(whole.test("٥")).toBe(true);
    expect(whole.test("-5")).toBe(false);
    for (const typed of ["-٢", "+۵", "7", "-"]) expect(signed.test(typed)).toBe(true);
    expect(signed.test("2.5")).toBe(false);
  });
});
