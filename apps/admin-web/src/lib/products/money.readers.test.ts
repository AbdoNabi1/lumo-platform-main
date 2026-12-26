import { describe, expect, it } from "vitest";
import { toDecimal, toSignedWholeNumber } from "./money";

describe("toDecimal", () => {
  it.each([
    ["12.5", 12.5],
    ["0", 0],
    ["100", 100],
    ["1,000.5", 1000.5],
    ["١٢٫٥", 12.5],
    ["۱۲٫۵", 12.5],
    [" 7.25 ", 7.25],
  ])("reads %j as %s", (typed, value) => {
    expect(toDecimal(typed)).toBe(value);
  });

  it.each(["", "0x10", "1e1", "Infinity", "NaN", "10,5", "-5", "+5", ".5", "5.", "5%", "1.2.3"])(
    "does not read %j",
    (typed) => {
      expect(toDecimal(typed)).toBeNull();
    },
  );

  it("does not read a number too large to be finite", () => {
    expect(toDecimal("9".repeat(400))).toBeNull();
  });
});

describe("toSignedWholeNumber", () => {
  it.each([
    ["5", 5],
    ["-5", -5],
    ["-1,000", -1000],
    ["-١٠", -10],
    [" -3 ", -3],
  ])("reads %j as %i", (typed, value) => {
    expect(toSignedWholeNumber(typed)).toBe(value);
  });

  it.each(["", "-", "--5", "+5", "1e1", "1,5", "5-", "10abc", "- 5"])(
    "does not read %j",
    (typed) => {
      expect(toSignedWholeNumber(typed)).toBeNull();
    },
  );
});
