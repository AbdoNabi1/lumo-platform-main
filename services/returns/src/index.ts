export { wireReturns } from "./composition";
export { NO_RETURN_REFUNDS, ReturnStockRefusedError } from "./application/ports";
export type {
  AcceptDecisionInput,
  AcceptDecisionOutput,
  AcceptItemsDeps,
} from "./application/accept-items.use-case";
export type {
  AcceptIntentLine,
  ReturnLineOutcome,
  RestockOutcomeKind,
} from "./domain/value-objects/accept-decision";
export type { ReturnDispositionValue } from "./domain/value-objects/return-disposition";
export type { ReturnsWiringDeps, WiredReturns } from "./composition";
export type {
  PaymentsPort,
  RefundRequestResult,
  RefundSettlement,
  RefundVerificationPort,
  ReturnRefundAttempts,
  ReturnOrderFacts,
  ReturnOrderLine,
  ReturnOrdersPort,
  AcceptPreviewDto,
  ReturnStockPort,
  ReturnStockLine,
  ReturnStockRequest,
  ReturnStockRefusal,
  ReturnStockResult,
  TenantScopedUnitOfWork,
} from "./application/ports";
export {
  assessStockDecisionCapacity,
  canonicalRef,
  capacityClassOf,
  computeReturnCapacity,
} from "./domain/return-capacity";
export type {
  CapacityClass,
  ReturnableLine,
  ReturnCapacity,
  ReviewReason,
  ReviewReasonCode,
  UnreadableReturn,
} from "./domain/return-capacity";
export { ReturnsController } from "./interfaces/returns.controller";
export type { ControllerResponse } from "./interfaces/presenter";
export { ReturnRequest } from "./domain/return-request";
export type { ReturnListing, ReturnRequestRepository } from "./domain/return-request-repository";
export {
  PrismaReturnRequestRepository,
  type PrismaReturnRequestRepositoryDeps,
} from "./infrastructure/prisma-return-request-repository";
export { RETURNS_PUBLISHED_EVENTS } from "./infrastructure/returns-event-translator";
export { RETURN_REFUSAL_STATUS, ReturnRefusalError } from "./domain/errors";
export type { ReturnRefusalCode } from "./domain/errors";
// The two semantic validators the returns side applies to what the stock coordinator answers; exported so the
// coordinator's own tests can assert it satisfies exactly the same predicates (never a re-implementation).
export { isCoherentStockOutcomes } from "./domain/stock-outcome-validation";
export { isValidAcceptPreview } from "./application/accept-preview-validation";
export { ListReturnsByOrder } from "./application/list-returns-by-order.use-case";
export type {
  ListReturnsByOrderInput,
  ReturnListResult,
} from "./application/list-returns-by-order.use-case";
export { computeSubmissionDigest } from "./application/create-return-request.use-case";
export { isRetryableTransactionError } from "./application/transaction-retry";
export { InMemoryReturnOrders } from "./infrastructure/in-memory-return-orders";
export { InMemoryTenantScopedUnitOfWork } from "./infrastructure/in-memory-unit-of-work";
export {
  PrismaTenantUnitOfWork,
  RETURNS_TRANSACTION_OPTIONS,
} from "./infrastructure/prisma-tenant-unit-of-work";
