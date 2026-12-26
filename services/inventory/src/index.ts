export {
  wireCommitFulfillmentStock,
  wireInventory,
  wireReleaseOrderReservations,
  wireReleaseOrderUnits,
  wireRestockReturnedItems,
} from "./composition";
export type { InventoryWiringDeps, WiredInventory } from "./composition";
export { InventoryController } from "./interfaces/inventory.controller";
export { WarehouseController } from "./interfaces/warehouse.controller";
export type { ControllerResponse } from "./interfaces/presenter";
export type { WarehouseOutput } from "./application/warehouse.use-cases";
export { InventoryItem } from "./domain/inventory-item";
export { pickLocation, type LocationLevel } from "./domain/pick-location";
export {
  HoldOrderUnits,
  StockShortageError,
  type HoldOrderUnitsDeps,
  type HoldOrderUnitsInput,
  type HoldUnits,
  type StockShortage,
} from "./application/hold-order-units.use-case";
export type { InventoryItemRepository } from "./domain/inventory-item-repository";
export type {
  InventoryAdjustmentLog,
  InventoryAdjustmentQuery,
  HistoryCursor,
} from "./domain/inventory-adjustment-log";
export {
  STOCK_ADJUSTMENT_KINDS,
  STOCK_ADJUSTMENT_REASONS,
  STOCK_NOTE_MAX_LENGTH,
  STOCK_QUANTITY_MAX,
  isStockAdjustmentReason,
  type InventoryAdjustmentAppend,
  type InventoryAdjustmentEntry,
  type StockAdjustmentKind,
  type StockAdjustmentReason,
} from "./domain/stock-adjustment";
export type {
  AdjustInventoryInput,
  AdjustInventoryOutput,
} from "./application/adjust-inventory.use-case";
export type { ReceiveStockInput, ReceiveStockOutput } from "./application/receive-stock.use-case";
export type {
  TransferStockInput,
  TransferStockOutput,
} from "./application/transfer-stock.use-case";
export type { TenantUnitOfWork } from "./application/ports/tenant-unit-of-work";
export type {
  StockProductStatus,
  StockVariantEntry,
  StockVariantQuery,
  StockVariantRef,
  StockVariantSource,
} from "./application/ports/stock-variant-source";
export type {
  ListStockLevelsInput,
  ListStockLevelsOutput,
  StockLevelCell,
  StockLocation,
  StockTotals,
  UnassignedStockLevel,
  VariantStockRow,
} from "./application/list-stock-levels.use-case";
export type {
  ProductStockSummary,
  SummarizeProductStockInput,
} from "./application/summarize-product-stock.use-case";
export type { ListInventoryAdjustmentsInput } from "./application/list-inventory-adjustments.use-case";
export type {
  StockLevelQuery,
  StockLevelReader,
  StockLevelRecord,
} from "./domain/stock-level-reader";
export type { StockWriteMeta } from "./application/stock-write-meta";
export { Warehouse } from "./domain/warehouse";
export type { WarehouseRepository } from "./domain/warehouse-repository";
export {
  PrismaInventoryItemRepository,
  type PrismaInventoryItemRepositoryDeps,
} from "./infrastructure/prisma-inventory-item-repository";
export {
  PrismaWarehouseRepository,
  type PrismaWarehouseRepositoryDeps,
} from "./infrastructure/prisma-warehouse-repository";
export { INVENTORY_PUBLISHED_EVENTS } from "./infrastructure/inventory-event-translator";
export {
  CommitFulfillmentStock,
  type CommitFulfillmentStockDeps,
  type CommitFulfillmentStockInput,
  type CommitFulfillmentStockLine,
  type CommitFulfillmentStockResult,
  type CommitLineOutcome,
  type CommitLineReason,
  type CommitStockRowEffect,
} from "./application/commit-fulfillment-stock.use-case";
export {
  ReleaseOrderReservations,
  type ReleaseOrderReservationsDeps,
  type ReleaseOrderReservationsInput,
  type ReleaseOrderReservationsResult,
} from "./application/release-order-reservations.use-case";
export {
  ReleaseOrderUnits,
  type OrderUnits,
  type ReleaseOrderUnitsDeps,
  type ReleaseOrderUnitsInput,
} from "./application/release-order-units.use-case";
export { isRetryableTransactionError, withTransactionRetry } from "./application/transaction-retry";
export {
  RestockReturnedItems,
  type RestockLineOutcome,
  type RestockLineOutcomeKind,
  type RestockLineRequest,
  type RestockReturnedItemsDeps,
  type RestockReturnedItemsInput,
  type RestockReturnedItemsResult,
  type RestockRowEffect,
  type RestockSnapshot,
  type RestockSnapshotInput,
} from "./application/restock-returned-items.use-case";
export {
  RESTOCK_REFUSAL_CODES,
  RestockRefusalError,
  type RestockCandidate,
  type RestockRefusalCode,
  type RestockRefusalLine,
  type RestockReviewReason,
} from "./domain/restock-errors";
export {
  planOrderRestock,
  snapshotRestockPools,
  type RestockLedgerFact,
  type RestockLinePlan,
  type RestockPlan,
  type RestockPlanInput,
  type RestockPoolSnapshotLine,
  type RestockPoolState,
  type RestockRowFact,
} from "./domain/order-restock-plan";
export type { OrderLedgerReader } from "./domain/order-ledger-reader";
export type { OrderLineIdentity } from "./domain/resolve-commit-target";
export {
  PrismaInventoryAdjustmentLog,
  type PrismaInventoryAdjustmentLogDeps,
} from "./infrastructure/prisma-inventory-adjustment-log";
