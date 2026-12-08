import { toErrorEnvelope, UnexpectedError } from "@platform/utils";
import type { AdminResponse } from "./admin-response";

/**
 * What a caller that REQUIRES the order's refund facts (records / totals) answers when it cannot read them:
 * a generic 503 through the flat error-envelope helper, with no provider, database or cause text. A rejected
 * read and a non-200 are the same failure; neither is ever turned into "nothing refunded".
 */
export function refundFactsUnavailable(): AdminResponse {
  return {
    status: 503,
    body: toErrorEnvelope(new UnexpectedError("The order's refund facts are unavailable")),
  };
}
