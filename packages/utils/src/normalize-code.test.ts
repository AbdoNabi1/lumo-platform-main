import { describe, expect, it } from "vitest";
import { DISCOUNT_CODE_PATTERN, normalizeCode } from "./normalize-code";

const cases = [
  [" شِيبنج-١٠ ", "شيبنج-10"],
  ["خـصم\u200f-۱۲", "خصم-12"],
  ["ｓａｖｅ１０", "SAVE10"],
  ["جمعة", "جمعة"],
  ["جمعه", "جمعه"],
] as const;

describe("discount code normal form", () => {
  it.each(cases)("normalizes %s", (input, output) => {
    expect(normalizeCode(input)).toBe(output);
    expect(DISCOUNT_CODE_PATTERN.test(output)).toBe(true);
  });
  it.each(["a b", "привет", "abc😀", "ab", "ش".repeat(33)])("rejects %s", (input) => {
    expect(DISCOUNT_CODE_PATTERN.test(normalizeCode(input))).toBe(false);
  });
  it("preserves every character allowed by the old pattern at every length", () => {
    for (const character of "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") {
      for (let length = 3; length <= 32; length++) {
        const value = character.repeat(length);
        expect(normalizeCode(value)).toBe(value);
        expect(DISCOUNT_CODE_PATTERN.test(value)).toBe(true);
      }
    }
  });
});
