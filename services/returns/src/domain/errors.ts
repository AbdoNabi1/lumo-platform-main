import { DomainError, type FieldIssue } from "@platform/utils";

/**
 * Refusals Returns answers with their own code (never a bare 422/409): the HTTP status each maps to. Later tasks add
 * their codes here (T2b `USE_NAMED_ACTION`, `RETURN_STALE`…, T3 `RETURN_DECISION_CONFLICT`…).
 */
export const RETURN_REFUSAL_STATUS = {
  RETURN_LINE_INVALID: 422,
  RETURN_QUANTITY_EXCEEDED: 409,
  RETURN_REVIEW_REQUIRED: 409,
  RETURN_SUBMISSION_CONFLICT: 409,
  RETURN_ORDER_NOT_SHIPPED: 409,
} as const;
export type ReturnRefusalCode = keyof typeof RETURN_REFUSAL_STATUS;

export interface ReturnRefusalOptions {
  readonly fields?: readonly FieldIssue[];
  readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * A request Returns understood and refuses on a business ground that has its own code. RETURNED through the presenter
 * (never thrown past the use case: a thrown unknown code would surface as a 500). `details` is an additive envelope
 * key the transport carries to the client (`toErrorEnvelope` drops `AppError.context`).
 */
export class ReturnRefusalError extends DomainError {
  readonly retryable = false;
  readonly refusalCode: ReturnRefusalCode;
  readonly fields: readonly FieldIssue[];
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: ReturnRefusalCode, text: string, options: ReturnRefusalOptions = {}) {
    super(`${code}: ${text}`, { code });
    this.refusalCode = code;
    this.fields = options.fields ?? [];
    this.details = options.details;
  }

  get httpStatus(): number {
    return RETURN_REFUSAL_STATUS[this.refusalCode];
  }
}
