import { runReadScoped, type Database, type Prisma, type TransactionClient } from "@platform/db";
import type {
  InventoryAdjustmentLog,
  InventoryAdjustmentQuery,
} from "../domain/inventory-adjustment-log";
import {
  assertAdjustmentAppend,
  type InventoryAdjustmentAppend,
  type InventoryAdjustmentEntry,
  type StockAdjustmentKind,
  type StockAdjustmentReason,
} from "../domain/stock-adjustment";

export interface PrismaInventoryAdjustmentLogDeps {
  readonly prisma: Database;
}

interface AdjustmentRow {
  readonly id: string;
  readonly tenantId: string;
  readonly itemId: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly warehouseId: string;
  readonly kind: string;
  readonly reason: string;
  readonly delta: number;
  readonly onHandAfter: number;
  readonly reservedAfter: number;
  readonly actorId: string | null;
  readonly note: string | null;
  readonly createdAt: Date;
}

/**
 * Production `InventoryAdjustmentLog` on `inventory.inventory_adjustments`. `record` joins the caller's stock
 * transaction (it never opens one of its own) and sends NO `createdAt`, so the database stamps the row.
 * Reads join `tx` when given, else scope a read to the tenant via `runReadScoped`.
 */
export class PrismaInventoryAdjustmentLog implements InventoryAdjustmentLog {
  private readonly prisma: Database;

  constructor(deps: PrismaInventoryAdjustmentLogDeps) {
    this.prisma = deps.prisma;
  }

  async record(
    entries: readonly InventoryAdjustmentAppend[],
    tenantId: string,
    tx: unknown,
  ): Promise<void> {
    if (tx === undefined || tx === null) {
      throw new Error(
        "PrismaInventoryAdjustmentLog.record requires the stock transaction client: history is written in the same transaction as the stock change.",
      );
    }
    for (const entry of entries) assertAdjustmentAppend(entry, tenantId);
    if (entries.length === 0) return;
    const client = tx as TransactionClient;
    await client.inventoryAdjustment.createMany({
      data: entries.map((entry) => ({
        id: entry.id,
        tenantId: entry.tenantId,
        itemId: entry.itemId,
        productRef: entry.productRef,
        variantRef: entry.variantRef,
        warehouseId: entry.warehouseId,
        kind: entry.kind,
        reason: entry.reason,
        delta: entry.delta,
        onHandAfter: entry.onHandAfter,
        reservedAfter: entry.reservedAfter,
        actorId: entry.actorId,
        note: entry.note,
      })),
    });
  }

  async list(
    query: InventoryAdjustmentQuery,
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly InventoryAdjustmentEntry[]> {
    const rows = await this.scoped(tenantId, tx, (client) =>
      client.inventoryAdjustment.findMany({
        where: { tenantId, ...filterClauses(query) },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: query.first + 1,
      }),
    );
    return rows.map(toEntry);
  }

  /** Reuses the caller's `tx` if given, else scopes a read via `runReadScoped` (ADR-0014). */
  private scoped<T>(
    tenantId: string,
    tx: unknown,
    run: (client: TransactionClient) => Promise<T>,
  ): Promise<T> {
    return tx !== undefined && tx !== null
      ? run(tx as TransactionClient)
      : runReadScoped(this.prisma, tenantId, run);
  }
}

/** Everything except the tenant, which every call site names explicitly in its `where`. */
function filterClauses(query: InventoryAdjustmentQuery): Prisma.InventoryAdjustmentWhereInput {
  const all: Prisma.InventoryAdjustmentWhereInput[] = [];
  if (query.variantId !== undefined && query.legacyItemIds !== undefined) {
    all.push({
      OR: [
        { variantRef: query.variantId },
        { variantRef: null, itemId: { in: [...query.legacyItemIds] } },
      ],
    });
  }
  if (query.after !== undefined) {
    const createdAt = new Date(query.after.createdAt);
    all.push({
      OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: query.after.id } }],
    });
  }
  return {
    ...(query.productId !== undefined ? { productRef: query.productId } : {}),
    ...(query.variantId !== undefined && query.legacyItemIds === undefined
      ? { variantRef: query.variantId }
      : {}),
    ...(query.warehouseId !== undefined ? { warehouseId: query.warehouseId } : {}),
    ...(all.length > 0 ? { AND: all } : {}),
  };
}

function toEntry(row: AdjustmentRow): InventoryAdjustmentEntry {
  return {
    id: row.id,
    tenantId: row.tenantId,
    itemId: row.itemId,
    productRef: row.productRef,
    variantRef: row.variantRef,
    warehouseId: row.warehouseId,
    kind: row.kind as StockAdjustmentKind,
    reason: row.reason as StockAdjustmentReason,
    delta: row.delta,
    onHandAfter: row.onHandAfter,
    reservedAfter: row.reservedAfter,
    actorId: row.actorId,
    note: row.note,
    createdAt: row.createdAt,
  };
}
