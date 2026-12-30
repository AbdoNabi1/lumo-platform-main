import { describe, expect, it } from "vitest";
import { normalizeDiscountCode } from "./discount-calculator";

describe("promotion code normalization", () => {
  it("matches marked Arabic text and Arabic digits with the stored code", () => {
    expect(normalizeDiscountCode(" شِيبنج-١٠ ")).toBe("شيبنج-10");
  });
});
