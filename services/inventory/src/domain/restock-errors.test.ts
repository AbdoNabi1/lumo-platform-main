import { DomainError } from "@platform/utils";
import { beforeEach, describe, expect, it } from "vitest";
import { RESTOCK_REFUSAL_CODES, RestockRefusalError } from "./restock-errors";

beforeEach(() => {
  expect.hasAssertions();
});

describe("RestockRefusalError", () => {
  it("lists exactly the two refusal codes", () => {
    expect(RESTOCK_REFUSAL_CODES).toEqual(["RESTOCK_LOCATION_REQUIRED", "RESTOCK_REVIEW_REQUIRED"]);
  });

  it("is a non-retryable DomainError whose `code` is the refusal code and whose message names the lines", () => {
    const location = new RestockRefusalError("RESTOCK_LOCATION_REQUIRED", [
      { lineRef: "line-a", candidates: [{ itemId: "i1", warehouseId: "w1", remaining: 2 }] },
      { lineRef: "line-b" },
    ]);
    expect(location).toBeInstanceOf(DomainError);
    expect(location.retryable).toBe(false);
    expect(location.code).toBe("RESTOCK_LOCATION_REQUIRED");
    expect(location.refusalCode).toBe("RESTOCK_LOCATION_REQUIRED");
    expect(location.message).toBe(
      "RESTOCK_LOCATION_REQUIRED: a stock location must be chosen for line-a, line-b",
    );
    expect(location.lines).toHaveLength(2);

    const review = new RestockRefusalError("RESTOCK_REVIEW_REQUIRED", [
      { lineRef: "line-c", reason: "variant_unproven" },
    ]);
    expect(review.code).toBe("RESTOCK_REVIEW_REQUIRED");
    expect(review.message).toBe(
      "RESTOCK_REVIEW_REQUIRED: the stock identity of line-c needs a manual review",
    );
  });
});
