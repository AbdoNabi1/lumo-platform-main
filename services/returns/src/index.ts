export { wireReturns } from "./composition";
export type { ReturnsWiringDeps, WiredReturns } from "./composition";
export type {
  PaymentsPort,
  RefundVerificationPort,
  ReturnOrderFacts,
  ReturnOrderLine,
  ReturnOrdersPort,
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
export {
  RETURNS_PUBLISHED_EVENTS,
  ReturnsEventTranslator,
} from "./infrastructure/returns-event-translator";
export { RETURN_REFUSAL_STATUS, ReturnRefusalError } from "./domain/errors";
export type { ReturnRefusalCode } from "./domain/errors";
export { ListReturnsByOrder } from "./application/list-returns-by-order.use-case";
export type {
  ListReturnsByOrderInput,
  ReturnListResult,
} from "./application/list-returns-by-order.use-case";
export {
  CreateReturnRequest,
  computeSubmissionDigest,
} from "./application/create-return-request.use-case";
export type {
  CreateReturnOutput,
  CreateReturnRequestDeps,
  CreateReturnRequestInput,
} from "./application/create-return-request.use-case";
export { isRetryableTransactionError } from "./application/transaction-retry";
export { InMemoryReturnOrders } from "./infrastructure/in-memory-return-orders";
export { InMemoryTenantScopedUnitOfWork } from "./infrastructure/in-memory-unit-of-work";
export {
  PrismaTenantUnitOfWork,
  RETURNS_TRANSACTION_OPTIONS,
} from "./infrastructure/prisma-tenant-unit-of-work";
