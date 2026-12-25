import type { Clock } from "@platform/contracts";
import {
  listedAdjustmentKinds,
  type InventoryAdjustmentLog,
  type InventoryAdjustmentQuery,
} from "../domain/inventory-adjustment-log";
import {
  assertAdjustmentAppend,
  type InventoryAdjustmentAppend,
  type InventoryAdjustmentEntry,
} from "../domain/stock-adjustment";
import { journalWrite } from "./in-memory-tenant-unit-of-work";

/** UUID equality as PostgreSQL's uuid type sees it: case-insensitive. Absent values never equal anything but absent. */
function sameUuid(left: string | null | undefined, right: string | null | undefined): boolean {
  return (left ?? null)?.toLowerCase() === (right ?? null)?.toLowerCase();
}

export interface InMemoryInventoryAdjustmentLogDeps {
  readonly clock: Clock;
}

/**
 * In-memory `InventoryAdjustmentLog`. The injected `Clock` stamps `createdAt` (the Prisma adapter lets the database
 * do it), the same invariants are asserted, and rows are stored by value so a later mutation of a caller's object
 * never reaches the store. A `record` made through an `InMemoryTransaction` registers the removal of exactly the rows
 * it appended, so a rollback never touches rows appended by any other execution.
 */
export class InMemoryInventoryAdjustmentLog implements InventoryAdjustmentLog {
  private readonly rows: InventoryAdjustmentEntry[] = [];
  private readonly clock: Clock;

  constructor(deps: InMemoryInventoryAdjustmentLogDeps) {
    this.clock = deps.clock;
  }

  record(
    entries: readonly InventoryAdjustmentAppend[],
    tenantId: string,
    tx: unknown,
  ): Promise<void> {
    // A throw inside the executor rejects the promise, exactly like the async Prisma adapter.
    return new Promise((resolve) => {
      for (const entry of entries) assertAdjustmentAppend(entry, tenantId);
      const createdAt = this.clock.now();
      const appended = entries.map((entry) => ({
        ...entry,
        createdAt: new Date(createdAt.getTime()),
      }));
      this.rows.push(...appended);
      journalWrite(tx, () => {
        for (const row of appended) {
          const index = this.rows.indexOf(row);
          if (index !== -1) this.rows.splice(index, 1);
        }
      });
      resolve();
    });
  }

  list(
    query: InventoryAdjustmentQuery,
    tenantId: string,
  ): Promise<readonly InventoryAdjustmentEntry[]> {
    return Promise.resolve(this.select(query, tenantId));
  }

  /**
   * Hand-written twin of the Prisma claim: a row for the same (tenant, fulfilment, item) `order_shipment` key already
   * exists → `false` and nothing is touched; else the row is appended (undone on rollback) → `true`. Like the
   * database, a reused history-row id is a failure (throws), never "already claimed".
   */
  claimOrderShipment(
    entry: InventoryAdjustmentAppend,
    tenantId: string,
    tx: unknown,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      assertAdjustmentAppend(entry, tenantId);
      if (entry.kind !== "order_shipment") {
        throw new Error("claimOrderShipment only claims kind 'order_shipment' rows");
      }
      const exists = this.rows.some(
        (row) =>
          row.kind === "order_shipment" &&
          row.tenantId === tenantId &&
          row.fulfillmentOrderId === entry.fulfillmentOrderId &&
          row.itemId === entry.itemId,
      );
      if (exists) {
        resolve(false);
        return;
      }
      if (this.rows.some((row) => row.id === entry.id)) {
        throw new Error("inventory adjustment id already exists");
      }
      const appended = { ...entry, createdAt: new Date(this.clock.now().getTime()) };
      this.rows.push(appended);
      journalWrite(tx, () => {
        const index = this.rows.indexOf(appended);
        if (index !== -1) this.rows.splice(index, 1);
      });
      resolve(true);
    });
  }

  /**
   * Hand-written twin of the Prisma `claimOrderReturn`: a row for the same (tenant, return, item) `order_return` key
   * already exists → `false` and nothing is touched; else the row is appended (undone on rollback) → `true`. A reused
   * history-row id is a failure (throws), never "already claimed".
   */
  claimOrderReturn(
    entry: InventoryAdjustmentAppend,
    tenantId: string,
    tx: unknown,
  ): Promise<boolean> {
    return this.claimRestock("order_return", "returnRequestId", entry, tenantId, tx);
  }

  /** Twin of the Prisma `claimOrderRefund`: the same rules on the (tenant, refund, item) key. */
  claimOrderRefund(
    entry: InventoryAdjustmentAppend,
    tenantId: string,
    tx: unknown,
  ): Promise<boolean> {
    return this.claimRestock("order_refund", "refundRequestId", entry, tenantId, tx);
  }

  private claimRestock(
    kind: "order_return" | "order_refund",
    source: "returnRequestId" | "refundRequestId",
    entry: InventoryAdjustmentAppend,
    tenantId: string,
    tx: unknown,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      assertAdjustmentAppend(entry, tenantId);
      if (entry.kind !== kind) throw new Error(`only '${kind}' rows are claimed here`);
      // PostgreSQL compares uuid columns by value, so the UUID key parts (source id, item id) and the history-row id
      // are compared canonically here; the tenant stays an exact string, like `order_ref` everywhere.
      const exists = this.rows.some(
        (row) =>
          row.kind === kind &&
          row.tenantId === tenantId &&
          sameUuid(row[source], entry[source]) &&
          sameUuid(row.itemId, entry.itemId),
      );
      if (exists) {
        resolve(false);
        return;
      }
      if (this.rows.some((row) => sameUuid(row.id, entry.id))) {
        throw new Error("inventory adjustment id already exists");
      }
      const appended = { ...entry, createdAt: new Date(this.clock.now().getTime()) };
      this.rows.push(appended);
      journalWrite(tx, () => {
        const index = this.rows.indexOf(appended);
        if (index !== -1) this.rows.splice(index, 1);
      });
      resolve(true);
    });
  }

  /**
   * Twin of the Prisma `findOrderLedger`: the three system kinds of the order under EXACTLY the given order_ref strings
   * (case sensitive, like `= ANY(text[])`), oldest first then by id, returned as copies. `tx` is accepted for port
   * parity; the in-memory store has no transaction-scoped read.
   */
  findOrderLedger(
    tenantId: string,
    orderRefs: readonly string[],
    _tx: unknown,
  ): Promise<readonly InventoryAdjustmentEntry[]> {
    const refs = new Set(orderRefs.filter((ref) => ref.trim().length > 0));
    if (refs.size === 0) return Promise.resolve([]);
    return Promise.resolve(
      this.rows
        .filter(
          (row) =>
            row.tenantId === tenantId &&
            ["order_shipment", "order_return", "order_refund"].includes(row.kind) &&
            row.orderRef != null &&
            refs.has(row.orderRef),
        )
        .sort((a, b) => {
          const byTime = a.createdAt.getTime() - b.createdAt.getTime();
          if (byTime !== 0) return byTime;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        })
        .map((row) => ({ ...row, createdAt: new Date(row.createdAt.getTime()) })),
    );
  }

  findOrderShipments(
    fulfillmentOrderId: string,
    tenantId: string,
    _tx: unknown,
  ): Promise<readonly InventoryAdjustmentEntry[]> {
    return Promise.resolve(
      this.rows
        .filter(
          (row) =>
            row.kind === "order_shipment" &&
            row.tenantId === tenantId &&
            row.fulfillmentOrderId === fulfillmentOrderId,
        )
        .sort((a, b) => {
          const byTime = a.createdAt.getTime() - b.createdAt.getTime();
          if (byTime !== 0) return byTime;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        })
        .map((row) => ({ ...row, createdAt: new Date(row.createdAt.getTime()) })),
    );
  }

  private select(
    query: InventoryAdjustmentQuery,
    tenantId: string,
  ): readonly InventoryAdjustmentEntry[] {
    const after = query.after;
    const kinds = listedAdjustmentKinds(query);
    const afterTime = after === undefined ? 0 : new Date(after.createdAt).getTime();
    return (
      this.rows
        .filter((row) => row.tenantId === tenantId)
        // applied BEFORE the slice so a page is always `first` visible rows
        .filter((row) => kinds.includes(row.kind))
        .filter((row) => query.productId === undefined || row.productRef === query.productId)
        .filter((row) => {
          if (query.variantId === undefined) return true;
          if (row.variantRef === query.variantId) return true;
          return (
            query.legacyItemIds !== undefined &&
            row.variantRef === null &&
            query.legacyItemIds.includes(row.itemId)
          );
        })
        .filter((row) => query.warehouseId === undefined || row.warehouseId === query.warehouseId)
        .filter((row) => {
          if (after === undefined) return true;
          const time = row.createdAt.getTime();
          return time < afterTime || (time === afterTime && row.id < after.id);
        })
        .sort((a, b) => {
          const byTime = b.createdAt.getTime() - a.createdAt.getTime();
          if (byTime !== 0) return byTime;
          return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
        })
        .slice(0, query.first + 1)
        .map((row) => ({ ...row, createdAt: new Date(row.createdAt.getTime()) }))
    );
  }
}
