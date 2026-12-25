export { wireFulfillment } from "./composition";
export type { FulfillmentWiringDeps, WiredFulfillment } from "./composition";
export { FULFILLMENT_TRANSACTION_OPTIONS } from "./composition";
export { FulfillmentController } from "./interfaces/fulfillment.controller";
export type { ControllerResponse } from "./interfaces/presenter";
export { FulfillmentOrder } from "./domain/fulfillment-order";
export type { FulfillmentOrderRepository } from "./domain/fulfillment-order-repository";
export {
  PrismaFulfillmentOrderRepository,
  type PrismaFulfillmentOrderRepositoryDeps,
} from "./infrastructure/prisma-fulfillment-order-repository";
export {
  FULFILLMENT_PUBLISHED_EVENTS,
  FulfillmentEventTranslator,
} from "./infrastructure/fulfillment-event-translator";
export type {
  FulfillmentNotificationDetail,
  NotificationPort as FulfillmentNotificationPort,
  OrderLineFact,
  OrderLinesPort,
  OrderLockState,
  OrderStockGatePort,
} from "./application/ports";
export {
  MANUAL_DISPATCH_START_STATUSES,
  ORDER_CANCEL_START_STATUSES,
} from "./domain/value-objects/fulfillment-status";
export {
  FULFILLMENT_REFUSAL_CODES,
  FulfillmentRefusalError,
  type FulfillmentRefusalCode,
} from "./domain/errors";
export type { MarkFulfillmentShippedInput } from "./application/mark-fulfillment-shipped.use-case";
export type { GetAllFulfillmentsByOrdersInput } from "./application/get-all-fulfillments-by-orders.use-case";
export type { CreateFulfillmentItemInput } from "./application/create-fulfillment.use-case";
export type {
  EnsureCarrierTargetInput,
  EnsureCarrierTargetOutput,
} from "./application/ensure-carrier-target.use-case";
export type {
  AttachCarrierShipmentInput,
  MirrorShipmentStatusInput,
} from "./application/carrier-fulfillment.use-cases";
export {
  canonicaliseRequest,
  carrierAvailability,
  checkAllocation,
  classifyFulfilment,
  computeOrderQuantities,
  CONSUMPTION_CLASSES,
  createAvailability,
  deriveAggregateStatus,
  EXACTNESS_INVALIDATING_WARNINGS,
  MAX_ACCOUNTING_QUANTITY,
  quantityFulfilmentOf,
  remainingRequest,
  wholeOrderRequest,
  type AggregateFulfilmentStatus,
  type AllocationRefusal,
  type AllocationRefusalCode,
  type CanonicalRequestLine,
  type CarrierAvailability,
  type CarrierRefusalReason,
  type ConsumptionClass,
  type CreateAvailability,
  type CreateRefusalReason,
  type LineQuantities,
  type OrderQuantities,
  type OrderQuantityTotals,
  type QuantityFulfilment,
  type QuantityItem,
  type QuantityOrderLine,
  type QuantityWarning,
  type QuantityWarningCode,
  type RequestFieldError,
  type RequestItemInput,
} from "./domain/fulfillment-quantities";
export { InMemoryOrderLines } from "./infrastructure/in-memory-port-adapters";
