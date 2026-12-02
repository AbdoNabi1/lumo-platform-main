import { describe, expect, it } from "vitest";
import { normalizeDigits, parseWholeQuantity } from "./digits";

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
