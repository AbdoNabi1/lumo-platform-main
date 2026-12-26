import { describe, expect, it } from "vitest";
import { ar } from "./ar";
import { en } from "./en";

/** A lone group ("1,500" kg, "1,250" KWD) is refused too, so the message asks for no commas. */
describe("the message for an amount or a number that cannot be read", () => {
  it("asks for it without commas, in English", () => {
    expect(en.formErrors.amount).toBe("Enter the amount without commas, like 1250.50.");
    expect(en.formErrors.number).toBe("Enter the number without commas, like 1500 or 1.5.");
  });

  it("asks for it without commas, in Arabic", () => {
    expect(ar.formErrors.amount).toBe("اكتب المبلغ من غير فاصلة، زي 1250.50");
    expect(ar.formErrors.number).toBe("اكتب الرقم من غير فاصلة، زي 1500 أو 1.5");
  });
});
