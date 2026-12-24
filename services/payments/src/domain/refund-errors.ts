import { DomainError } from "@platform/utils";

/** This refund was not paid; the same key can never send again. HTTP 409 `REFUND_REFUSED`. */
export class RefundNotPaidError extends DomainError {
  readonly retryable = false;
  constructor(message = "The refund was refused and nothing was paid") {
    super(message, { code: "REFUND_REFUSED" });
  }
}

/** Another refund on this payment is sent and not confirmed (M6). HTTP 409 `REFUND_UNCONFIRMED`. */
export class RefundUnconfirmedError extends DomainError {
  readonly retryable = false;
  constructor(message = "A refund on this payment is not confirmed yet") {
    super(message, { code: "REFUND_UNCONFIRMED" });
  }
}

export const REFUND_NOT_SETTLEABLE =
  "Only a sent, unconfirmed refund can be settled, 10 minutes or more after it was sent";

/** Staff settlement preconditions not met (M5). HTTP 409 `REFUND_NOT_SETTLEABLE`. */
export class RefundNotSettleableError extends DomainError {
  readonly retryable = false;
  constructor(message: string) {
    super(message, { code: "REFUND_NOT_SETTLEABLE" });
  }
}
