import type { Clock, IdGenerator } from "@platform/contracts";
import {
  lockOrderForStock,
  PrismaOutboxStore,
  PrismaUnitOfWork,
  type Database,
  type TransactionClient,
} from "@platform/db";
import type { EventSerializer } from "@platform/domain-events";
import {
  InMemoryEventBus,
  InMemoryEventPublisher,
  InMemoryOutboxStore,
  OutboxRelay,
  OutboxWriter,
  rootEventContext,
  type Subscriber,
} from "@platform/messaging";
import type { TransactionalUnitOfWork } from "@platform/repository";
import { AdjustInventory } from "./application/adjust-inventory.use-case";
import { CheckAvailability } from "./application/check-availability.use-case";
import { CommitFulfillmentStock } from "./application/commit-fulfillment-stock.use-case";
import { CommitReservation } from "./application/commit-reservation.use-case";
import { ListInventoryAdjustments } from "./application/list-inventory-adjustments.use-case";
import { ListInventoryByProduct } from "./application/list-inventory-by-product.use-case";
import { ListInventoryItems } from "./application/list-inventory-items.use-case";
import { ListStockLevels } from "./application/list-stock-levels.use-case";
import { SummarizeProductStock } from "./application/summarize-product-stock.use-case";
import type { StockVariantSource } from "./application/ports/stock-variant-source";
import { ReceiveStock } from "./application/receive-stock.use-case";
import type { TenantUnitOfWork } from "./application/ports/tenant-unit-of-work";
import { ReleaseOrderReservations } from "./application/release-order-reservations.use-case";
import { ReleaseOrderUnits } from "./application/release-order-units.use-case";
import { HoldOrderUnits } from "./application/hold-order-units.use-case";
import { ReleaseReservation } from "./application/release-reservation.use-case";
import { RestockReturnedItems } from "./application/restock-returned-items.use-case";
import { ReserveStock } from "./application/reserve-stock.use-case";
import { TransferStock } from "./application/transfer-stock.use-case";
import {
  DeactivateWarehouse,
  ListWarehouses,
  RegisterWarehouse,
} from "./application/warehouse.use-cases";
import type { InventoryAdjustmentLog } from "./domain/inventory-adjustment-log";
import type { InventoryItemRepository } from "./domain/inventory-item-repository";
import type { OrderLedgerReader } from "./domain/order-ledger-reader";
import type { StockLevelReader } from "./domain/stock-level-reader";
import type { WarehouseRepository } from "./domain/warehouse-repository";
import { InMemoryInventoryAdjustmentLog } from "./infrastructure/in-memory-inventory-adjustment-log";
import { InMemoryInventoryItemRepository } from "./infrastructure/in-memory-inventory-item-repository";
import { InMemoryTenantUnitOfWork } from "./infrastructure/in-memory-tenant-unit-of-work";
import { InMemoryUnitOfWork } from "./infrastructure/in-memory-unit-of-work";
import { InMemoryWarehouseRepository } from "./infrastructure/in-memory-warehouse-repository";
import { InventoryEventTranslator } from "./infrastructure/inventory-event-translator";
import { PrismaInventoryAdjustmentLog } from "./infrastructure/prisma-inventory-adjustment-log";
import { PrismaInventoryItemRepository } from "./infrastructure/prisma-inventory-item-repository";
import { PrismaTenantUnitOfWork } from "./infrastructure/prisma-tenant-unit-of-work";
import { PrismaWarehouseRepository } from "./infrastructure/prisma-warehouse-repository";
import { InventoryController } from "./interfaces/inventory.controller";
import { WarehouseController } from "./interfaces/warehouse.controller";

/**
 * Interactive-transaction options of inventory's production unit of work (Prisma's default is 5 s): the order-lock
 * holders wait up to 15 s for the lock and then commit several stock rows, so the whole attempt needs more headroom.
 */
export const STOCK_TRANSACTION_OPTIONS = { timeoutMs: 30_000, maxWaitMs: 10_000 } as const;

export interface InventoryWiringDeps {
  readonly serializer: EventSerializer;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /**
   * Production persistence (G-39/C-01). Present ⇒ `PrismaInventoryItemRepository` +
   * `PrismaWarehouseRepository` + `PrismaUnitOfWork`; absent ⇒ in-memory, unchanged. ADR-0014
   * (WP-10, T10.3): the repositories built here are tenant-agnostic singletons — no `tenantId` at
   * composition time any more.
   */
  readonly prisma?: Database;
  /**
   * UUID source for the stock history rows (A2.3). Defaults to `crypto.randomUUID`; tests inject a counter so the
   * ids are fixtures. The ROW id is never derived from an event id.
   */
  readonly newHistoryId?: () => string;
  /**
   * The inventory-owned catalog port (T3): a flat, variant-id keyset page of variants with their product facts. The
   * composition root of `apps/admin` supplies the catalog-backed adapter; absent ⇒ `UnavailableStockVariantSource`
   * (fail loud: the levels read is then unusable, nothing else is).
   */
  readonly stockVariantSource?: StockVariantSource;
}

/** Placeholder for compositions with no catalog: the levels read throws instead of silently returning nothing. */
class UnavailableStockVariantSource implements StockVariantSource {
  listVariants(): never {
    throw new Error(
      "InventoryWiringDeps.stockVariantSource is not wired: the stock levels read needs the catalog.",
    );
  }
}

export interface WiredInventory {
  readonly inventory: InventoryController;
  readonly warehouse: WarehouseController;
  /**
   * The same `WarehouseRepository` instance `warehouse` above is built from (Phase 3 Task 10) —
   * exposed so a cross-context read adapter (e.g. Checkout's `InventoryValidationPort`) can list
   * the tenant's warehouses directly (`list`) without a second, state-disconnected repository
   * instance. Same minimal-exposure convention as `WiredPricing.priceRepository`.
   */
  readonly warehouseRepository: WarehouseRepository;
  /**
   * The same `InventoryItemRepository` instance `inventory` above is built from (Phase 3 Task 12) —
   * exposed so a cross-context adapter (Orders' `InventoryPort`) can call
   * `findByProductAndWarehouse`/`findByReservationReference` directly, without a second,
   * state-disconnected repository instance. Same minimal-exposure convention as
   * `warehouseRepository` above.
   */
  readonly inventoryItemRepository: InventoryItemRepository;
  /**
   * The append-only staff stock history (plan W3a-D4). Written by the receive/adjust/transfer use cases inside
   * their own tenant transaction; exposed for the read side (T3) and for tests.
   */
  readonly adjustmentLog: InventoryAdjustmentLog;
  /**
   * The batched stock-row reader (T3-B): the same repository instance as `inventoryItemRepository`, typed as the
   * read port so cross-context adapters never see the write surface.
   */
  readonly stockLevelReader: StockLevelReader;
  /**
   * Commits the reserved stock of one dispatched fulfilment (`execute` in its own locked tenant transaction,
   * `executeIn` inside the caller's, which must already hold the order lock).
   */
  readonly commitFulfillmentStock: CommitFulfillmentStock;
  /** Releases an order's remaining reservations inside the caller's (locked) transaction; cancel cleanup only. */
  readonly releaseOrderReservations: ReleaseOrderReservations;
  /** Gives back the units a refund took off an order, inside the caller's (locked) transaction. */
  readonly releaseOrderUnits: ReleaseOrderUnits;
  /** Holds the units an edit added to an order, inside the caller's (locked) transaction. */
  readonly holdOrderUnits: HoldOrderUnits;
  /**
   * Puts the units of an accepted return back on the rows the order's ledger took them from: `executeIn` /
   * `previewIn` run inside the caller's tenant transaction, which must already hold the order lock (the Returns
   * coordinator in `apps/admin`). Never opens a transaction of its own.
   */
  readonly restockReturnedItems: RestockReturnedItems;
  /** The order-ledger read side (`order_shipment` + `order_return` of one order): the same instance as `adjustmentLog`, typed narrowly. */
  readonly orderLedger: OrderLedgerReader;
  /**
   * The tenant unit of work every stock path here uses, so cancel cleanup and the synchronous cancel runner share
   * the SAME stores and transaction machinery instead of building a second graph.
   */
  readonly tenantUnitOfWork: TenantUnitOfWork;
  readonly drainOutbox: () => Promise<number>;
  readonly deliveredEventTypes: readonly string[];
}

/** Builds both controllers from an already-wired repo set — shared by both branches so the use-case wiring is written exactly once. */
function buildControllers(
  items: InventoryItemRepository & StockLevelReader,
  warehouses: WarehouseRepository,
  unitOfWork: TransactionalUnitOfWork<unknown>,
  tenantUnitOfWork: TenantUnitOfWork,
  adjustments: InventoryAdjustmentLog,
  deps: InventoryWiringDeps,
  lockOrder?: CommitFulfillmentStockLockOrder,
): {
  inventory: InventoryController;
  warehouse: WarehouseController;
  commitFulfillmentStock: CommitFulfillmentStock;
  releaseOrderReservations: ReleaseOrderReservations;
  releaseOrderUnits: ReleaseOrderUnits;
  holdOrderUnits: HoldOrderUnits;
  restockReturnedItems: RestockReturnedItems;
} {
  // The three STAFF stock writes (receive/adjust/transfer) run in a tenant-scoped transaction with the history
  // row; reserve/release/commit keep the global unit of work (order flows are not logged, plan D4).
  const stockWrite = {
    items,
    adjustments,
    tenantUnitOfWork,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
    newHistoryId: deps.newHistoryId ?? (() => crypto.randomUUID()),
  };
  const commitFulfillmentStock = new CommitFulfillmentStock({
    ...stockWrite,
    ...(lockOrder !== undefined ? { lockOrder } : {}),
  });
  const releaseOrderReservations = new ReleaseOrderReservations({
    items,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
  });
  const releaseOrderUnits = new ReleaseOrderUnits({
    items,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
  });
  const holdOrderUnits = new HoldOrderUnits({
    items,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
  });
  const restockReturnedItems = new RestockReturnedItems({
    items,
    adjustments,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
    newHistoryId: stockWrite.newHistoryId,
  });
  const controller = new InventoryController({
    receiveStock: new ReceiveStock(stockWrite),
    reserveStock: new ReserveStock({
      items,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
    }),
    releaseReservation: new ReleaseReservation({
      items,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
    }),
    adjustInventory: new AdjustInventory(stockWrite),
    commitReservation: new CommitReservation({
      items,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
    }),
    transferStock: new TransferStock(stockWrite),
    listInventoryItems: new ListInventoryItems({ items }),
    checkAvailability: new CheckAvailability({ items }),
    listInventoryByProduct: new ListInventoryByProduct({ items }),
    listStockLevels: new ListStockLevels({
      levels: items,
      warehouses,
      variants: deps.stockVariantSource ?? new UnavailableStockVariantSource(),
    }),
    listInventoryAdjustments: new ListInventoryAdjustments({ adjustments, items }),
    summarizeProductStock: new SummarizeProductStock({ levels: items, warehouses }),
  });

  const warehouseController = new WarehouseController({
    registerWarehouse: new RegisterWarehouse({
      warehouses,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
    }),
    deactivateWarehouse: new DeactivateWarehouse({
      warehouses,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
    }),
    listWarehouses: new ListWarehouses({ warehouses }),
  });

  return {
    inventory: controller,
    warehouse: warehouseController,
    commitFulfillmentStock,
    releaseOrderReservations,
    releaseOrderUnits,
    holdOrderUnits,
    restockReturnedItems,
  };
}

type CommitFulfillmentStockLockOrder = NonNullable<
  ConstructorParameters<typeof CommitFulfillmentStock>[0]["lockOrder"]
>;

/** `execute` takes the order's stock lock first; `lockOrderForStock` is the one shared helper (`@platform/db`). */
const lockOrderInTransaction: CommitFulfillmentStockLockOrder = async (tx, tenantId, orderRef) => {
  await lockOrderForStock(tx as TransactionClient, tenantId, orderRef);
};

type PrismaStockWiringDeps = Pick<
  InventoryWiringDeps,
  "serializer" | "idGenerator" | "clock" | "newHistoryId"
> & { readonly prisma: Database };

/** The Prisma stores the stock coordinators need, built exactly as `wireInventory` builds them. */
function buildPrismaStockStores(deps: PrismaStockWiringDeps) {
  const outbox = new OutboxWriter({
    store: new PrismaOutboxStore(deps.prisma),
    translator: new InventoryEventTranslator(),
    serializer: deps.serializer,
    clock: deps.clock,
    producer: "inventory",
  });
  const context = rootEventContext(deps.idGenerator);
  return {
    items: new PrismaInventoryItemRepository({ prisma: deps.prisma, outbox, context }),
    adjustments: new PrismaInventoryAdjustmentLog({ prisma: deps.prisma }),
    tenantUnitOfWork: new PrismaTenantUnitOfWork(deps.prisma, STOCK_TRANSACTION_OPTIONS),
  };
}

/**
 * Worker/consumer factory (the worker has no `wireInventory`): a production `CommitFulfillmentStock` over the same
 * Prisma stores and the 30 s / 10 s tenant unit of work. Its `execute` locks the order; its `executeIn` runs in the
 * caller's already-locked, tenant-scoped transaction.
 */
export function wireCommitFulfillmentStock(deps: PrismaStockWiringDeps): CommitFulfillmentStock {
  const { items, adjustments, tenantUnitOfWork } = buildPrismaStockStores(deps);
  return new CommitFulfillmentStock({
    items,
    adjustments,
    tenantUnitOfWork,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
    newHistoryId: deps.newHistoryId ?? (() => crypto.randomUUID()),
    lockOrder: lockOrderInTransaction,
  });
}

/** Worker/consumer factory for `ReleaseOrderReservations` over the same Prisma stores. */
export function wireReleaseOrderReservations(
  deps: PrismaStockWiringDeps,
): ReleaseOrderReservations {
  const { items } = buildPrismaStockStores(deps);
  return new ReleaseOrderReservations({ items, idGenerator: deps.idGenerator, clock: deps.clock });
}

/** Worker/consumer factory for `RestockReturnedItems` over the same Prisma stores. */
export function wireRestockReturnedItems(deps: PrismaStockWiringDeps): RestockReturnedItems {
  const { items, adjustments } = buildPrismaStockStores(deps);
  return new RestockReturnedItems({
    items,
    adjustments,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
    newHistoryId: deps.newHistoryId ?? (() => crypto.randomUUID()),
  });
}

/** Worker/consumer factory for `ReleaseOrderUnits` over the same Prisma stores. */
export function wireReleaseOrderUnits(deps: PrismaStockWiringDeps): ReleaseOrderUnits {
  const { items } = buildPrismaStockStores(deps);
  return new ReleaseOrderUnits({ items, idGenerator: deps.idGenerator, clock: deps.clock });
}

/**
 * Composition root for the Inventory context. Prisma slice (`PrismaInventoryItemRepository` +
 * `PrismaWarehouseRepository` + `PrismaUnitOfWork`) when `prisma` is present; else in-memory.
 */
export function wireInventory(deps: InventoryWiringDeps): WiredInventory {
  if (deps.prisma !== undefined) {
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(deps.prisma),
      translator: new InventoryEventTranslator(),
      serializer: deps.serializer,
      clock: deps.clock,
      producer: "inventory",
    });
    // ADR-0014, WP-10 T10.3: no tenantId at composition time — every repository takes it per
    // call and merges it into the event context at write time.
    const context = rootEventContext(deps.idGenerator);
    const items = new PrismaInventoryItemRepository({ prisma: deps.prisma, outbox, context });
    const warehouses = new PrismaWarehouseRepository({ prisma: deps.prisma, outbox, context });
    const unitOfWork = new PrismaUnitOfWork(deps.prisma);
    const adjustments = new PrismaInventoryAdjustmentLog({ prisma: deps.prisma });
    // The same unit of work serves the synchronous cancellation cleanup, which holds the order lock across several
    // commits + a release: Prisma's 5 s interactive-transaction default is too short for that.
    const tenantUnitOfWork = new PrismaTenantUnitOfWork(deps.prisma, STOCK_TRANSACTION_OPTIONS);
    const {
      inventory,
      warehouse,
      commitFulfillmentStock,
      releaseOrderReservations,
      releaseOrderUnits,
      holdOrderUnits,
      restockReturnedItems,
    } = buildControllers(
      items,
      warehouses,
      unitOfWork,
      tenantUnitOfWork,
      adjustments,
      deps,
      lockOrderInTransaction,
    );

    return {
      inventory,
      warehouse,
      warehouseRepository: warehouses,
      inventoryItemRepository: items,
      adjustmentLog: adjustments,
      stockLevelReader: items,
      commitFulfillmentStock,
      releaseOrderReservations,
      releaseOrderUnits,
      holdOrderUnits,
      restockReturnedItems,
      orderLedger: adjustments,
      tenantUnitOfWork,
      drainOutbox: async () => 0,
      deliveredEventTypes: [],
    };
  }

  const outboxStore = new InMemoryOutboxStore();
  const outboxWriter = new OutboxWriter({
    store: outboxStore,
    translator: new InventoryEventTranslator(),
    serializer: deps.serializer,
    clock: deps.clock,
    producer: "inventory",
  });
  const context = rootEventContext(deps.idGenerator);

  const items = new InMemoryInventoryItemRepository({ outbox: outboxWriter, context });
  const warehouses = new InMemoryWarehouseRepository({ outbox: outboxWriter, context });
  const unitOfWork = new InMemoryUnitOfWork();
  const adjustments = new InMemoryInventoryAdjustmentLog({ clock: deps.clock });
  // Real, scoped rollback in memory: the items, history and outbox writes made through a staff run's transaction
  // are undone individually when it throws; other executions' writes (reserve/release/commit, warehouses) are not.
  const tenantUnitOfWork = new InMemoryTenantUnitOfWork();
  const {
    inventory,
    warehouse,
    commitFulfillmentStock,
    releaseOrderReservations,
    releaseOrderUnits,
    holdOrderUnits,
    restockReturnedItems,
  } = buildControllers(items, warehouses, unitOfWork, tenantUnitOfWork, adjustments, deps);

  const bus = new InMemoryEventBus();
  const delivered: string[] = [];
  const sink: Subscriber = async (record) => {
    delivered.push(record.headers.type ?? record.topic);
  };
  bus.subscribe("inventory.inventory_item.adjusted.v1", sink);
  bus.subscribe("inventory.warehouse.registered.v1", sink);
  bus.subscribe("inventory.warehouse.deactivated.v1", sink);

  const relay = new OutboxRelay({
    store: outboxStore,
    publisher: new InMemoryEventPublisher(bus),
    clock: deps.clock,
  });

  return {
    inventory,
    warehouse,
    warehouseRepository: warehouses,
    inventoryItemRepository: items,
    adjustmentLog: adjustments,
    stockLevelReader: items,
    commitFulfillmentStock,
    releaseOrderReservations,
    releaseOrderUnits,
    holdOrderUnits,
    restockReturnedItems,
    orderLedger: adjustments,
    tenantUnitOfWork,
    drainOutbox: () => relay.drainOnce(),
    deliveredEventTypes: delivered,
  };
}
