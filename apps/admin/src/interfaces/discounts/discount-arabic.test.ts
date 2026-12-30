import { describe, expect, it } from "vitest";
import { discountInputSchema } from "./discount-input";
import { toPromotionFields } from "./discount-dto";

describe("Arabic discount input", () => {
  it("accepts and normalizes marked Arabic codes", () => {
    const result = discountInputSchema.safeParse({
      type: "free_shipping",
      method: "code",
      code: "شِيبنج-١٠",
      minimumRequirement: { kind: "none" },
      customerEligibility: { kind: "all" },
      oncePerCustomer: false,
      combinesWith: { product: false, order: false, shipping: false },
      startsAt: "2026-01-01T00:00:00.000Z",
    });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.code).toBe("شيبنج-10");
      expect(toPromotionFields({ ...result.data, code: "شِيبنج-١٠" }).name).toBe("شيبنج-10");
    }
  });
});
