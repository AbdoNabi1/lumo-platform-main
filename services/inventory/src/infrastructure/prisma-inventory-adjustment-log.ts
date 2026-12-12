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
  readonly orderRef: string | null;
  readonly fulfillmentOrderId: string | null;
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
        ...(entry.orderRef != null ? { orderRef: entry.orderRef } : {}),
        ...(entry.fulfillmentOrderId != null
          ? { fulfillmentOrderId: entry.fulfillmentOrderId }
          : {}),
      })),
    });
  }

  /**
   * Parameterised `INSERT … ON CONFLICT (tenant_id, fulfillment_order_id, item_id) WHERE kind = 'order_shipment' DO
   * NOTHING RETURNING id` in the caller's tenant-scoped transaction. The conflict target is the semantic shipment
   * key, so ONLY a duplicate of that key yields "no row returned" (= already claimed). Any other failure — a reused
   * history-row id (primary key), a CHECK, an RLS refusal — throws and rolls the caller's whole attempt back, never
   * read as "already committed". A concurrent uncommitted insert of the same key makes this statement WAIT for that
   * transaction, then returns no row: no unique violation, no aborted transaction.
   */
  async claimOrderShipment(
    entry: InventoryAdjustmentAppend,
    tenantId: string,
    tx: unknown,
  ): Promise<boolean> {
    if (tx === undefined || tx === null) {
      throw new Error(
        "PrismaInventoryAdjustmentLog.claimOrderShipment requires the stock transaction client: the claim is part of the stock transaction.",
      );
    }
    assertAdjustmentAppend(entry, tenantId);
    if (entry.kind !== "order_shipment") {
      throw new Error("claimOrderShipment only claims kind 'order_shipment' rows");
    }
    const client = tx as TransactionClient;
    const rows = await client.$queryRaw<{ id: string }[]>`
      INSERT INTO "inventory"."inventory_adjustments"
        ("id", "tenant_id", "item_id", "product_ref", "variant_ref", "warehouse_id", "kind", "reason", "delta",
         "on_hand_after", "reserved_after", "actor_id", "note", "order_ref", "fulfillment_order_id")
      VALUES
        (${entry.id}::uuid, ${entry.tenantId}, ${entry.itemId}::uuid, ${entry.productRef}, ${entry.variantRef},
         ${entry.warehouseId}, 'order_shipment', ${entry.reason}, ${entry.delta}::integer,
         ${entry.onHandAfter}::integer, ${entry.reservedAfter}::integer, ${entry.actorId}, ${entry.note},
         ${entry.orderRef ?? null}, ${entry.fulfillmentOrderId ?? null}::uuid)
      ON CONFLICT ("tenant_id", "fulfillment_order_id", "item_id") WHERE "kind" = 'order_shipment'
      DO NOTHING
      RETURNING "id"`;
    return rows.length === 1;
  }

  async findOrderShipments(
    fulfillmentOrderId: string,
    tenantId: string,
    tx: unknown,
  ): Promise<readonly InventoryAdjustmentEntry[]> {
    if (tx === undefined || tx === null) {
      throw new Error(
        "PrismaInventoryAdjustmentLog.findOrderShipments requires the stock transaction client.",
      );
    }
    const rows = await (tx as TransactionClient).inventoryAdjustment.findMany({
      where: { tenantId, kind: "order_shipment", fulfillmentOrderId },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    return rows.map(toEntry);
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
    // R9: without the opt-in the kind never reaches the page (excluded here, before `take`)
    ...(query.includeOrderShipments === true ? {} : { kind: { not: "order_shipment" } }),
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
    ...(row.orderRef !== null ? { orderRef: row.orderRef } : {}),
    ...(row.fulfillmentOrderId !== null ? { fulfillmentOrderId: row.fulfillmentOrderId } : {}),
    createdAt: row.createdAt,
  };
}
