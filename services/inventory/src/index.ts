export { wireInventory } from "./composition";
export type { InventoryWiringDeps, WiredInventory } from "./composition";
export { InventoryController } from "./interfaces/inventory.controller";
export { WarehouseController } from "./interfaces/warehouse.controller";
export type { ControllerResponse } from "./interfaces/presenter";
export type { WarehouseOutput } from "./application/warehouse.use-cases";
export { InventoryItem } from "./domain/inventory-item";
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
