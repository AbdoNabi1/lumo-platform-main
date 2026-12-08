import { DomainError } from "@platform/utils";

/** The recognizable code of {@link RefundFactsUnavailableError} (the presenter maps it to HTTP 503). */
export const REFUND_FACTS_UNAVAILABLE_CODE = "REFUND_FACTS_UNAVAILABLE";

/**
 * A list read that REQUIRES the orders' recorded refunds (the Unpaid / partially-refunded predicates)
 * could not read them. It is a named type, not message text: the repository throws it, `ListOrders`
 * turns it into an error `Result`, and callers answer a generic 503. The message is fixed and generic —
 * the database cause is logged where it happened and is never attached here, so it cannot leak.
 * Never substitute an empty/zero id set for it: that would list orders as if nothing were refunded.
 */
export class RefundFactsUnavailableError extends DomainError {
  readonly retryable = true;

  constructor() {
    super("The order refund facts are unavailable", { code: REFUND_FACTS_UNAVAILABLE_CODE });
  }
}
