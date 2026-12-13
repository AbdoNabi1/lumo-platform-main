import { DomainError } from "@platform/utils";

/**
 * The refusal codes Fulfillment answers with HTTP 409 and a flat envelope (`code`, `message:
 * "<CODE>: <text>"`). `PAYMENT_REFUNDED` is deliberately NOT here: it is a route-layer refusal over
 * money facts Fulfillment never reads.
 */
export const FULFILLMENT_REFUSAL_CODES = [
  "SHIPMENT_PROVIDER_UNAVAILABLE",
  "CARRIER_MANAGED",
  "ALREADY_SHIPPED",
  "FULFILLMENT_NOT_SHIPPABLE",
  "ORDER_NOT_OPEN",
  // Wave 3b-1b-2: partial-quantity fulfilment refusals (409 through the presenter, never 422).
  "OVER_FULFILLMENT",
  "LEGACY_FULFILMENT_AMBIGUOUS",
  "PARTIAL_FULFILLMENT_DISABLED",
  "CARRIER_PARTIAL_UNSUPPORTED",
] as const;

export type FulfillmentRefusalCode = (typeof FULFILLMENT_REFUSAL_CODES)[number];

/**
 * A request Fulfillment understood and refuses on a business ground that has its own code. Mirrors
 * shipping's `CarrierError`: the presenter maps it to 409 with the code and merchant-safe text — an
 * unknown error code would otherwise fall through to 422.
 */
export class FulfillmentRefusalError extends DomainError {
  readonly retryable = false;
  readonly refusalCode: FulfillmentRefusalCode;

  constructor(code: FulfillmentRefusalCode, text: string) {
    super(`${code}: ${text}`, { code });
    this.refusalCode = code;
  }
}
