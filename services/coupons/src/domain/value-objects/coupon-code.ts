import { Guard, ValueObject } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";
import { DISCOUNT_CODE_PATTERN, normalizeCode, ValidationError } from "@platform/utils";

interface CouponCodeProps {
  readonly value: string;
}

/** A redeemable coupon code — normalized upper-case, validated format. */
export class CouponCode extends ValueObject<CouponCodeProps> {
  static create(value: string): Result<CouponCode, ValidationError> {
    const guarded = Guard.againstEmpty(value, "code");
    if (!guarded.ok) return err(guarded.error);
    const normalized = normalizeCode(value);
    if (!DISCOUNT_CODE_PATTERN.test(normalized)) {
      return err(
        new ValidationError("Invalid coupon code", [
          { field: "code", message: "must be 3-32 Arabic or English letters, digits, _ or -" },
        ]),
      );
    }
    return ok(new CouponCode({ value: normalized }));
  }

  get value(): string {
    return this.props.value;
  }
}
