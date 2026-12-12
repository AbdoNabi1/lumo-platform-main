import { describe, expect, it } from "vitest";
import { err, ok } from "@platform/types";
import { BusinessRuleError, NotFoundError, ValidationError } from "@platform/utils";
import { FULFILLMENT_REFUSAL_CODES, FulfillmentRefusalError } from "../domain/errors";
import { present } from "./presenter";

describe("present — FulfillmentRefusalError", () => {
  it.each(FULFILLMENT_REFUSAL_CODES)(
    "%s answers 409 with a flat, non-retryable envelope",
    (code) => {
      expect.hasAssertions();
      const response = present(err(new FulfillmentRefusalError(code, "merchant-safe text")), 200);

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        code,
        message: `${code}: merchant-safe text`,
        retryable: false,
        fields: [],
      });
    },
  );

  it("lists exactly the five codes of the contract (PAYMENT_REFUNDED is a route-layer refusal)", () => {
    expect.hasAssertions();
    expect([...FULFILLMENT_REFUSAL_CODES]).toEqual([
      "SHIPMENT_PROVIDER_UNAVAILABLE",
      "CARRIER_MANAGED",
      "ALREADY_SHIPPED",
      "FULFILLMENT_NOT_SHIPPABLE",
      "ORDER_NOT_OPEN",
    ]);
  });

  it("leaves the other error statuses and the success path alone", () => {
    expect.hasAssertions();
    expect(present(ok({ a: 1 }), 201)).toEqual({ status: 201, body: { a: 1 } });
    expect(present(err(new NotFoundError("x")), 200).status).toBe(404);
    expect(present(err(new ValidationError("x")), 200).status).toBe(422);
    expect(present(err(new BusinessRuleError("x")), 200).status).toBe(409);
  });
});
