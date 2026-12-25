import { ProductRef, UniqueEntityId } from "@platform/domain";
import { CommitFulfillmentStock } from "../application/commit-fulfillment-stock.use-case";
import { RestockReturnedItems } from "../application/restock-returned-items.use-case";
import type { InventoryAdjustmentLog } from "../domain/inventory-adjustment-log";
import { InventoryItem } from "../domain/inventory-item";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import { Quantity } from "../domain/value-objects/quantity";
import { WarehouseId } from "../domain/value-objects/warehouse-id";
import { buildStockApp } from "./stock-app";
import { FIXED_NOW, TENANT_A, fid } from "./stock-fixtures";

/** One reservation held on a seeded row. */
export interface SeededReservation {
  readonly reference: string;
  readonly quantity: number;
}

/** Test seams on the instrumented stores; every field is optional and consulted per call. */
export interface CommitHooks {
  /** Runs before the n-th (1-based) `items.save`; throw to fail it. */
  beforeSave?: (itemId: string, nth: number) => void;
  /** Runs before each `claimOrderShipment`; return a boolean to override the real answer, or throw. */
  claim?: (nth: number) => boolean | undefined;
  /** Runs before each `claimOrderReturn` (the returns restock); same contract as `claim`. */
  claimReturn?: (nth: number) => boolean | undefined;
  /** Runs before each `claimOrderRefund`; same contract as `claim`. */
  claimRefund?: (nth: number) => boolean | undefined;
  /** Runs before each `findByProduct`; throw to fail the read. */
  beforeFind?: (productId: string) => void;
}

/**
 * In-memory fixture for the coordinator tests: the staff-stock app (rollback-capable tenant unit of work, clone-on-read
 * items, ledger twin, outbox) plus recording wrappers around the stores. `calls` lists every store call in order
 * (`findOrderShipments`, `findByProduct:<product>`, `claim:<itemId>`, `save:<itemId>`), so grouping, claim-before-save
 * and deterministic row order are assertable.
 */
export function buildCommitApp(
  options: {
    readonly lockOrder?: (tx: unknown, tenantId: string, orderRef: string) => Promise<void>;
    readonly maxAttempts?: number;
  } = {},
) {
  const app = buildStockApp();
  const calls: string[] = [];
  const hooks: CommitHooks = {};
  let saves = 0;
  let claims = 0;
  let returnClaims = 0;
  let refundClaims = 0;

  const items = Object.create(app.items) as InventoryItemRepository;
  items.save = async (item, tenantId, tx) => {
    saves += 1;
    calls.push(`save:${item.id.toString()}`);
    hooks.beforeSave?.(item.id.toString(), saves);
    await app.items.save(item, tenantId, tx);
  };
  items.findByProduct = async (productId, tenantId) => {
    calls.push(`findByProduct:${productId}`);
    hooks.beforeFind?.(productId);
    return app.items.findByProduct(productId, tenantId);
  };

  const adjustments: InventoryAdjustmentLog = {
    record: (entries, tenantId, tx) => app.adjustments.record(entries, tenantId, tx),
    list: (query, tenantId) => app.adjustments.list(query, tenantId),
    findOrderShipments: (fulfillmentOrderId, tenantId, tx) => {
      calls.push("findOrderShipments");
      return app.adjustments.findOrderShipments(fulfillmentOrderId, tenantId, tx);
    },
    claimOrderShipment: async (entry, tenantId, tx) => {
      claims += 1;
      calls.push(`claim:${entry.itemId}`);
      const forced = hooks.claim?.(claims);
      if (forced !== undefined) return forced;
      return app.adjustments.claimOrderShipment(entry, tenantId, tx);
    },
    claimOrderReturn: async (entry, tenantId, tx) => {
      returnClaims += 1;
      calls.push(`claimReturn:${entry.itemId}`);
      const forced = hooks.claimReturn?.(returnClaims);
      if (forced !== undefined) return forced;
      return app.adjustments.claimOrderReturn(entry, tenantId, tx);
    },
    claimOrderRefund: async (entry, tenantId, tx) => {
      refundClaims += 1;
      calls.push(`claimRefund:${entry.itemId}`);
      const forced = hooks.claimRefund?.(refundClaims);
      if (forced !== undefined) return forced;
      return app.adjustments.claimOrderRefund(entry, tenantId, tx);
    },
    findOrderLedger: (tenantId, orderRefs, tx) => {
      calls.push("findOrderLedger");
      return app.adjustments.findOrderLedger(tenantId, orderRefs, tx);
    },
  };

  const runs = { count: 0 };
  const tenantUnitOfWork = {
    run: <T>(tenantId: string, work: (tx: unknown) => Promise<T>): Promise<T> => {
      runs.count += 1;
      calls.push("tx:begin");
      return app.tenantUnitOfWork.run(tenantId, work);
    },
  };

  const commit = new CommitFulfillmentStock({
    ...app.deps,
    items,
    adjustments,
    tenantUnitOfWork,
    ...(options.lockOrder !== undefined ? { lockOrder: options.lockOrder } : {}),
    ...(options.maxAttempts !== undefined ? { maxAttempts: options.maxAttempts } : {}),
  });

  /** The returns restock over the SAME recording stores (`calls` also lists `findOrderLedger`, `claimReturn:<itemId>`). */
  const restock = new RestockReturnedItems({
    items,
    adjustments,
    idGenerator: app.deps.idGenerator,
    clock: app.deps.clock,
    newHistoryId: app.deps.newHistoryId,
  });

  /**
   * Stores a row straight into the repository: `onHand` units, one reservation per entry of `reservations` (ids
   * `fid(0x600 + 16n + i)`). No event, no ledger row — seeding is not the system under test.
   */
  async function seedRow(
    n: number,
    where: { productId: string; warehouseId: string; variantId: string | null },
    onHand: number,
    reservations: readonly SeededReservation[] = [],
    tenantId = TENANT_A,
  ): Promise<string> {
    const product = ProductRef.create(where.productId);
    const warehouse = WarehouseId.create(where.warehouseId);
    const stocked = Quantity.create(Math.max(onHand, 1));
    if (!product.ok || !warehouse.ok || !stocked.ok) throw new Error("fixture");
    const id = fid(0x200 + n);
    const item = InventoryItem.create(
      UniqueEntityId.from(id),
      product.value,
      warehouse.value,
      where.variantId,
    );
    if (onHand > 0) item.receive(stocked.value, "seed-event", FIXED_NOW);
    reservations.forEach((held, index) => {
      const quantity = Quantity.create(held.quantity);
      if (!quantity.ok) throw new Error("fixture");
      item.reserve(
        UniqueEntityId.from(fid(0x600 + 16 * n + index)),
        quantity.value,
        held.reference,
        "seed-event",
        FIXED_NOW,
      );
    });
    const before = new Set(app.outboxStore.snapshot());
    await app.items.save(item, tenantId);
    app.outboxStore.remove(app.outboxStore.snapshot().filter((entry) => !before.has(entry)));
    return id;
  }

  /** The stored row (null when absent), read straight from the real store. */
  const row = (itemIdValue: string, tenantId = TENANT_A) =>
    app.items.findById(itemIdValue, tenantId);

  return {
    app,
    /** The recording item store, for a use case built in the test. */
    items,
    commit,
    restock,
    calls,
    hooks,
    runs,
    seedRow,
    row,
    shipments: (tenantId = TENANT_A) =>
      app.adjustments
        .list({ first: 100, includeOrderShipments: true }, tenantId)
        .then((rows) => rows.filter((entry) => entry.kind === "order_shipment")),
    saveCount: () => saves,
    claimCount: () => claims,
    returnClaimCount: () => returnClaims,
  };
}

export type CommitApp = ReturnType<typeof buildCommitApp>;
