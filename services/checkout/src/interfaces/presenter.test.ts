import { describe, expect, it } from "vitest";
import { err } from "@platform/types";
import { BusinessRuleError } from "@platform/utils";
import { OutOfStockError } from "../domain/out-of-stock-error";
import { present } from "./presenter";

describe("checkout presenter stock refusals", () => {
  it("exposes only the deliberately public stock lines", () => {
    const lines = [{ productId: "p1", variantId: null, title: null, requested: 2, available: 1 }];
    expect(present(err(new OutOfStockError("short", lines)), 200)).toMatchObject({
      status: 409,
      body: { code: "BUSINESS_RULE", message: "OUT_OF_STOCK: short", lines },
    });
  });
  it("does not expose lines or private context for an unrelated business rule", () => {
    const other = present(
      err(new BusinessRuleError("other", { context: { secret: "private" } })),
      200,
    );
    expect(other.body).not.toHaveProperty("lines");
    expect(other.body).not.toHaveProperty("secret");
  });
});
