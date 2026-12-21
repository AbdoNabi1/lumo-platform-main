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
export { RETURNS_PUBLISHED_EVENTS } from "./infrastructure/returns-event-translator";
