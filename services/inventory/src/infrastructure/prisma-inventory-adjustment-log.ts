import { runReadScoped, type Database, type Prisma, type TransactionClient } from "@platform/db";
import {
  listedAdjustmentKinds,
  type InventoryAdjustmentLog,
  type InventoryAdjustmentQuery,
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
  readonly returnRequestId: string | null;
  readonly refundRequestId: string | null;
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
        ...(entry.returnRequestId != null ? { returnRequestId: entry.returnRequestId } : {}),
        ...(entry.refundRequestId != null ? { refundRequestId: entry.refundRequestId } : {}),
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

  /**
   * Parameterised `INSERT … ON CONFLICT (tenant_id, return_request_id, item_id) WHERE kind = 'order_return' DO NOTHING
   * RETURNING id` in the caller's tenant-scoped transaction: the twin of {@link claimOrderShipment} for the restock
   * claim. ONLY a duplicate of the (return, item) key yields "no row returned" (= already claimed, `false`); a reused
   * history-row id (PK), a CHECK, an RLS refusal or any other failure throws and rolls the caller's attempt back.
   */
  async claimOrderReturn(
    entry: InventoryAdjustmentAppend,
    tenantId: string,
    tx: unknown,
  ): Promise<boolean> {
    if (tx === undefined || tx === null) {
      throw new Error(
        "PrismaInventoryAdjustmentLog.claimOrderReturn requires the stock transaction client: the claim is part of the stock transaction.",
      );
    }
    assertAdjustmentAppend(entry, tenantId);
    if (entry.kind !== "order_return") {
      throw new Error("claimOrderReturn only claims kind 'order_return' rows");
    }
    const client = tx as TransactionClient;
    const rows = await client.$queryRaw<{ id: string }[]>`
      INSERT INTO "inventory"."inventory_adjustments"
        ("id", "tenant_id", "item_id", "product_ref", "variant_ref", "warehouse_id", "kind", "reason", "delta",
         "on_hand_after", "reserved_after", "actor_id", "note", "order_ref", "return_request_id")
      VALUES
        (${entry.id}::uuid, ${entry.tenantId}, ${entry.itemId}::uuid, ${entry.productRef}, ${entry.variantRef},
         ${entry.warehouseId}, 'order_return', ${entry.reason}, ${entry.delta}::integer,
         ${entry.onHandAfter}::integer, ${entry.reservedAfter}::integer, ${entry.actorId}, ${entry.note},
         ${entry.orderRef ?? null}, ${entry.returnRequestId ?? null}::uuid)
      ON CONFLICT ("tenant_id", "return_request_id", "item_id") WHERE "kind" = 'order_return'
      DO NOTHING
      RETURNING "id"`;
    return rows.length === 1;
  }

  /** The twin of {@link claimOrderReturn} on `(tenant_id, refund_request_id, item_id) WHERE kind = 'order_refund'`. */
  async claimOrderRefund(
    entry: InventoryAdjustmentAppend,
    tenantId: string,
    tx: unknown,
  ): Promise<boolean> {
    if (tx === undefined || tx === null) {
      throw new Error(
        "PrismaInventoryAdjustmentLog.claimOrderRefund requires the stock transaction client: the claim is part of the stock transaction.",
      );
    }
    assertAdjustmentAppend(entry, tenantId);
    if (entry.kind !== "order_refund") {
      throw new Error("claimOrderRefund only claims kind 'order_refund' rows");
    }
    const client = tx as TransactionClient;
    const rows = await client.$queryRaw<{ id: string }[]>`
      INSERT INTO "inventory"."inventory_adjustments"
        ("id", "tenant_id", "item_id", "product_ref", "variant_ref", "warehouse_id", "kind", "reason", "delta",
         "on_hand_after", "reserved_after", "actor_id", "note", "order_ref", "refund_request_id")
      VALUES
        (${entry.id}::uuid, ${entry.tenantId}, ${entry.itemId}::uuid, ${entry.productRef}, ${entry.variantRef},
         ${entry.warehouseId}, 'order_refund', ${entry.reason}, ${entry.delta}::integer,
         ${entry.onHandAfter}::integer, ${entry.reservedAfter}::integer, ${entry.actorId}, ${entry.note},
         ${entry.orderRef ?? null}, ${entry.refundRequestId ?? null}::uuid)
      ON CONFLICT ("tenant_id", "refund_request_id", "item_id") WHERE "kind" = 'order_refund'
      DO NOTHING
      RETURNING "id"`;
    return rows.length === 1;
  }

  /**
   * Every system ledger row (`order_shipment`, `order_return`, `order_refund`) of one order under EXACTLY the given order_ref
   * spellings. Raw SQL with the kind list written as a literal: Postgres can use the partial index
   * `inventory_adjustments_order_ledger_idx` only when the WHERE provably implies its predicate, which a bound
   * parameter list would not. The tenant predicate is explicit (the tenant-where scanner does not read `$queryRaw`;
   * this SQL text is pinned by a unit test).
   */
  async findOrderLedger(
    tenantId: string,
    orderRefs: readonly string[],
    tx: unknown,
  ): Promise<readonly InventoryAdjustmentEntry[]> {
    if (tx === undefined || tx === null) {
      throw new Error(
        "PrismaInventoryAdjustmentLog.findOrderLedger requires the stock transaction client.",
      );
    }
    const refs = [...new Set(orderRefs.filter((ref) => ref.trim().length > 0))];
    if (refs.length === 0) return [];
    const rows = await (tx as TransactionClient).$queryRaw<AdjustmentRow[]>`
      SELECT "id", "tenant_id" AS "tenantId", "item_id" AS "itemId", "product_ref" AS "productRef",
             "variant_ref" AS "variantRef", "warehouse_id" AS "warehouseId", "kind", "reason", "delta",
             "on_hand_after" AS "onHandAfter", "reserved_after" AS "reservedAfter", "actor_id" AS "actorId", "note",
             "order_ref" AS "orderRef", "fulfillment_order_id" AS "fulfillmentOrderId",
             "return_request_id" AS "returnRequestId", "refund_request_id" AS "refundRequestId",
             "created_at" AS "createdAt"
        FROM "inventory"."inventory_adjustments"
       WHERE "tenant_id" = ${tenantId}
         AND "order_ref" = ANY(${refs}::text[])
         AND "kind" IN ('order_shipment', 'order_return', 'order_refund')
       ORDER BY "created_at" ASC, "id" ASC`;
    return rows.map(toEntry);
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
    // in the same where as `take` and the cursor, so a page is always `first` visible rows (R9)
    kind: { in: [...listedAdjustmentKinds(query)] },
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
    // loose `!= null`: rows from an older shape (and test mocks) have no such field at all, never emit `undefined`
    ...(row.returnRequestId != null ? { returnRequestId: row.returnRequestId } : {}),
    ...(row.refundRequestId != null ? { refundRequestId: row.refundRequestId } : {}),
    createdAt: row.createdAt,
  };
}
