import { runReadScoped, type Database, type TransactionClient } from "@platform/db";
import type { EventContext, OutboxWriter } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import type { Prisma } from "@prisma/client";
import type { FulfillmentOrder } from "../domain/fulfillment-order";
import type { FulfillmentOrderRepository } from "../domain/fulfillment-order-repository";
import { FulfillmentOrderMapper } from "./fulfillment-order.mapper";

type FulfillmentOrderWithAttempts = Prisma.FulfillmentOrderGetPayload<{
  include: { attempts: true };
}>;

/** Rebuilds the aggregate from a row + its attempts (JSON columns need explicit shapes). */
function hydrate(row: FulfillmentOrderWithAttempts): FulfillmentOrder {
  return FulfillmentOrderMapper.toDomain(
    {
      ...row,
      items: row.items as {
        productRef: string;
        quantity: number;
        orderItemRef?: string;
        variantRef?: string;
      }[],
      carrierReference: row.carrierReference as {
        carrier: string;
        carrierShipmentId: string;
      },
      // Array-of-objects JSON columns need the `unknown` hop: Prisma's `JsonValue` union has no
      // structural overlap with a concrete element shape (comparability fails, not just assignability).
      packages: row.packages as unknown as {
        reference: string;
        itemRefs: readonly string[];
        weightGrams: number;
      }[],
    },
    row.attempts,
  );
}

export interface PrismaFulfillmentOrderRepositoryDeps {
  readonly prisma: Database;
  readonly outbox: OutboxWriter<TransactionClient>;
  readonly context: EventContext;
}

/**
 * Production `FulfillmentOrderRepository` on the `fulfillment` schema. Attempts are append-only
 * (`skipDuplicates`, PK = entity id — the observability trail is never rewritten). Optimistic
 * locking + same-transaction outbox per ADR-0003. Carrier data is a carrier-agnostic reference
 * only — no provider-specific columns.
 */
export class PrismaFulfillmentOrderRepository implements FulfillmentOrderRepository {
  private readonly deps: PrismaFulfillmentOrderRepositoryDeps;

  constructor(deps: PrismaFulfillmentOrderRepositoryDeps) {
    this.deps = deps;
  }

  async save(fulfillmentOrder: FulfillmentOrder, tenantId: string, tx?: unknown): Promise<void> {
    const client = this.requireTx(tx);
    const fulfillmentOrderId = fulfillmentOrder.id.toString();
    const row = FulfillmentOrderMapper.toRow(fulfillmentOrder, tenantId);

    if (fulfillmentOrder.version === 0) {
      await client.fulfillmentOrder.create({
        data: {
          ...row,
          items: row.items,
          carrierReference: row.carrierReference,
          packages: row.packages,
        },
      });
    } else {
      const updated = await client.fulfillmentOrder.updateMany({
        where: { id: fulfillmentOrderId, tenantId, version: fulfillmentOrder.version },
        data: {
          status: row.status,
          carrierReference: row.carrierReference,
          trackingNumber: row.trackingNumber,
          packages: row.packages,
          deliveredAt: row.deliveredAt,
          // Wave 3b-1b: a status-only update must NOT drop the manual hand-off fields or the marker.
          manualCarrierName: row.manualCarrierName,
          trackingUrl: row.trackingUrl,
          dispatchedAt: row.dispatchedAt,
          version: { increment: 1 },
        },
      });
      if (updated.count === 0) {
        throw new ConcurrencyError(
          `FulfillmentOrder ${fulfillmentOrderId} was modified concurrently (expected version ${fulfillmentOrder.version})`,
        );
      }
    }

    const attempts = FulfillmentOrderMapper.toAttemptRows(fulfillmentOrder, tenantId);
    if (attempts.length > 0) {
      await client.fulfillmentAttempt.createMany({ data: attempts, skipDuplicates: true });
    }

    await this.deps.outbox.write(
      fulfillmentOrder.pullDomainEvents(),
      { ...this.deps.context, tenantId },
      client,
    );
  }

  /** ADR-0014: `tenantId` is an explicit parameter; reuse the caller's `tx` if given, else scope via `runReadScoped`. */
  async findById(id: string, tenantId: string, tx?: unknown): Promise<FulfillmentOrder | null> {
    return this.findOne({ id, tenantId }, tenantId, tx);
  }

  /** Every fulfilment of the order in this tenant, oldest first (cancellation cleanup reads all of them). */
  async findAllByOrderRef(
    orderRef: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly FulfillmentOrder[]> {
    const run = (client: TransactionClient) =>
      client.fulfillmentOrder.findMany({
        where: { tenantId, orderRef },
        include: { attempts: { orderBy: { occurredAt: "asc" } } },
        // `id` breaks `createdAt` ties (one transaction stamps equal timestamps): oldest first, always.
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
    const rows =
      tx !== undefined && tx !== null
        ? await run(tx as TransactionClient)
        : await runReadScoped(this.deps.prisma, tenantId, run);
    return rows.map(hydrate);
  }

  /**
   * Wave 3b-1b-2: ONE tenant-scoped query for every fulfilment of every given order, grouped oldest first by
   * `(createdAt, id)` (served by `fulfillment_orders_tenant_id_order_ref_idx`). Attempts are NOT loaded: the
   * quantity accounting never reads them, so the aggregates carry `attempts = []`.
   */
  async findAllByOrderRefs(
    orderRefs: readonly string[],
    tenantId: string,
    tx?: unknown,
  ): Promise<ReadonlyMap<string, readonly FulfillmentOrder[]>> {
    const wanted = [...new Set(orderRefs)];
    const grouped = new Map<string, FulfillmentOrder[]>();
    if (wanted.length === 0) return grouped;
    const run = (client: TransactionClient) =>
      client.fulfillmentOrder.findMany({
        where: { tenantId, orderRef: { in: wanted } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
    const rows =
      tx !== undefined && tx !== null
        ? await run(tx as TransactionClient)
        : await runReadScoped(this.deps.prisma, tenantId, run);
    for (const row of rows) {
      const bucket = grouped.get(row.orderRef);
      const aggregate = hydrate({ ...row, attempts: [] });
      if (bucket === undefined) grouped.set(row.orderRef, [aggregate]);
      else bucket.push(aggregate);
    }
    return grouped;
  }

  async findByOrderRef(
    orderRef: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<FulfillmentOrder | null> {
    // The most recently opened one, so this agrees with `findByOrderRefs` (an order can have a
    // cancelled fulfillment order and a newer one).
    return this.findOne({ orderRef, tenantId }, tenantId, tx, [
      { createdAt: "desc" },
      { id: "desc" },
    ]);
  }

  /** One tenant-scoped query for the whole page; newest first, so the first row seen per order ref is its current fulfillment order. */
  async findByOrderRefs(
    orderRefs: readonly string[],
    tenantId: string,
    tx?: unknown,
  ): Promise<ReadonlyMap<string, FulfillmentOrder>> {
    const found = new Map<string, FulfillmentOrder>();
    if (orderRefs.length === 0) return found;
    const run = (client: TransactionClient) =>
      client.fulfillmentOrder.findMany({
        where: { tenantId, orderRef: { in: [...orderRefs] } },
        include: { attempts: { orderBy: { occurredAt: "asc" } } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      });
    const rows =
      tx !== undefined && tx !== null
        ? await run(tx as TransactionClient)
        : await runReadScoped(this.deps.prisma, tenantId, run);
    for (const row of rows) {
      if (found.has(row.orderRef)) continue;
      found.set(row.orderRef, hydrate(row));
    }
    return found;
  }

  private async findOne(
    where: { readonly tenantId: string } & Record<string, string>,
    tenantId: string,
    tx: unknown,
    orderBy?: readonly { readonly createdAt?: "desc"; readonly id?: "desc" }[],
  ): Promise<FulfillmentOrder | null> {
    const run = (client: TransactionClient) =>
      client.fulfillmentOrder.findFirst({
        where,
        include: { attempts: { orderBy: { occurredAt: "asc" } } },
        ...(orderBy === undefined ? {} : { orderBy: [...orderBy] }),
      });
    const row =
      tx !== undefined && tx !== null
        ? await run(tx as TransactionClient)
        : await runReadScoped(this.deps.prisma, tenantId, run);
    return row === null ? null : hydrate(row);
  }

  private requireTx(tx: unknown): TransactionClient {
    if (tx === undefined || tx === null) {
      throw new Error(
        "PrismaFulfillmentOrderRepository.save requires the unit of work's transaction client (ADR-0003).",
      );
    }
    return tx as TransactionClient;
  }
}
