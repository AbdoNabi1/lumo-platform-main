import { DomainError, type FieldIssue } from "@platform/utils";

/**
 * Refusals Returns answers with their own code (never a bare 422/409): the HTTP status each maps to. Later tasks add
 * their codes here (T3 `RETURN_DECISION_CONFLICT`…).
 */
export const RETURN_REFUSAL_STATUS = {
  RETURN_LINE_INVALID: 422,
  RETURN_QUANTITY_EXCEEDED: 409,
  RETURN_REVIEW_REQUIRED: 409,
  RETURN_SUBMISSION_CONFLICT: 409,
  RETURN_ORDER_NOT_SHIPPED: 409,
  // T2b: a graph-valid edge that only its named action may walk (`details`: fromStatus, toStatus, action)
  USE_NAMED_ACTION: 409,
  // T2b: the removed legacy accept path (`details`: requiredUiVersion, endpoint)
  UPDATE_REQUIRED: 409,
  // T2b: the caller's `expectedVersion` is behind the stored return (`details`: currentVersion, currentStatus)
  RETURN_STALE: 409,
  // T2b: a stored inspection result of one line disagrees with the request (`details`: itemRef, stored)
  RETURN_INSPECTION_CONFLICT: 409,
  // T2b (declared here because the strict domain accept needs it; T3 owns the endpoint): required receipt/inspection
  // evidence is absent (`details`: missing)
  RETURN_EVIDENCE_MISSING: 409,
  RETURN_DECISION_CONFLICT: 409,
  RESTOCK_LOCATION_REQUIRED: 409,
  RESTOCK_REVIEW_REQUIRED: 409,
  SHIPMENT_STOCK_PENDING: 409,
  RESTOCK_UNAVAILABLE: 409,
  // the resolution was NOT decided: another refund on the order is sent and unconfirmed
  RETURN_REFUND_BLOCKED: 409,
  // Close: the decided refund is not paid
  RETURN_REFUND_NOT_COMPLETED: 409,
  // Finish: the return has no refund decision to finish
  RETURN_REFUND_NOT_DECIDED: 409,
  // Finish: an old failed refund does not prove that nothing was paid; staff must say so first
  RETURN_REFUND_UNPROVEN: 409,
  // these three come after the decision was stored: what happened to its money
  REFUND_UNCONFIRMED: 409,
  REFUND_REFUSED: 409,
  RETURN_REFUND_NOT_POSSIBLE: 409,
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
  readonly retryable: boolean;
  readonly refusalCode: ReturnRefusalCode;
  readonly fields: readonly FieldIssue[];
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: ReturnRefusalCode, text: string, options: ReturnRefusalOptions = {}) {
    super(`${code}: ${text}`, { code });
    this.refusalCode = code;
    this.retryable = code === "SHIPMENT_STOCK_PENDING";
    this.fields = options.fields ?? [];
    this.details = options.details;
  }

  get httpStatus(): number {
    return RETURN_REFUSAL_STATUS[this.refusalCode];
  }
}
