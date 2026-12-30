import { describe, expect, it } from "vitest";
import { CouponCode } from "./coupon-code";

describe("Arabic coupon codes", () => {
  it("normalizes marked Arabic text and Arabic digits", () => {
    const result = CouponCode.create(" شِيبنج-١٠ ");
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.value).toBe("شيبنج-10");
  });
});
