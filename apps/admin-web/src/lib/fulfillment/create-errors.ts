import type { Dictionary } from "@/messages/en";

/**
 * The message `createFulfillment` returns (outcome `error`) when the API answered 2xx but the body carried no
 * fulfilment id. It is a marker the action recognises, never shown to a merchant. Client-safe module.
 */
export const UNEXPECTED_CREATE_RESPONSE = "Create fulfillment answered without a fulfillment id";

/** The 409 refusal codes `POST /fulfillments` answers with, each mapped to ONE dictionary sentence. */
const CREATE_REFUSAL_KEYS = new Map<string, keyof Dictionary["fulfillmentCreateForm"]["errors"]>([
  ["OVER_FULFILLMENT", "OVER_FULFILLMENT"],
  ["LEGACY_FULFILMENT_AMBIGUOUS", "LEGACY_FULFILMENT_AMBIGUOUS"],
  ["PARTIAL_FULFILLMENT_DISABLED", "PARTIAL_FULFILLMENT_DISABLED"],
  ["ORDER_NOT_OPEN", "ORDER_NOT_OPEN"],
  ["PAYMENT_REFUNDED", "PAYMENT_REFUNDED"],
  ["NOTHING_REMAINING", "NOTHING_REMAINING"],
]);

/** The sentence for a known refusal code, else `null`. A `Map`, never a prototype lookup. */
export function createRefusalMessage(
  code: string | null | undefined,
  copy: Dictionary["fulfillmentCreateForm"]["errors"],
): string | null {
  if (code === undefined || code === null) return null;
  const key = CREATE_REFUSAL_KEYS.get(code);
  return key === undefined ? null : copy[key];
}
