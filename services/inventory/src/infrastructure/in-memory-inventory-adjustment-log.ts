import type { Clock } from "@platform/contracts";
import type {
  InventoryAdjustmentLog,
  InventoryAdjustmentQuery,
} from "../domain/inventory-adjustment-log";
import {
  assertAdjustmentAppend,
  type InventoryAdjustmentAppend,
  type InventoryAdjustmentEntry,
} from "../domain/stock-adjustment";
import type { SnapshotParticipant } from "./in-memory-tenant-unit-of-work";

export interface InMemoryInventoryAdjustmentLogDeps {
  readonly clock: Clock;
}

/**
 * In-memory `InventoryAdjustmentLog`. The injected `Clock` stamps `createdAt` (the Prisma adapter lets the database
 * do it), the same invariants are asserted, and rows are stored by value so a later mutation of a caller's object
 * never reaches the store. Takes part in `InMemoryTenantUnitOfWork` rollback through `capture()`.
 */
export class InMemoryInventoryAdjustmentLog implements InventoryAdjustmentLog, SnapshotParticipant {
  private rows: InventoryAdjustmentEntry[] = [];
  private readonly clock: Clock;

  constructor(deps: InMemoryInventoryAdjustmentLogDeps) {
    this.clock = deps.clock;
  }

  record(
    entries: readonly InventoryAdjustmentAppend[],
    tenantId: string,
    _tx: unknown,
  ): Promise<void> {
    // A throw inside the executor rejects the promise, exactly like the async Prisma adapter.
    return new Promise((resolve) => {
      for (const entry of entries) assertAdjustmentAppend(entry, tenantId);
      const createdAt = this.clock.now();
      for (const entry of entries) {
        this.rows.push({ ...entry, createdAt: new Date(createdAt.getTime()) });
      }
      resolve();
    });
  }

  list(
    query: InventoryAdjustmentQuery,
    tenantId: string,
  ): Promise<readonly InventoryAdjustmentEntry[]> {
    return Promise.resolve(this.select(query, tenantId));
  }

  private select(
    query: InventoryAdjustmentQuery,
    tenantId: string,
  ): readonly InventoryAdjustmentEntry[] {
    const after = query.after;
    const afterTime = after === undefined ? 0 : new Date(after.createdAt).getTime();
    return this.rows
      .filter((row) => row.tenantId === tenantId)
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
      .map((row) => ({ ...row, createdAt: new Date(row.createdAt.getTime()) }));
  }

  capture(): () => void {
    const saved = this.rows.slice();
    return () => {
      this.rows = saved;
    };
  }
}
