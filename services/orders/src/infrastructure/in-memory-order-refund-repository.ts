import {
  assertOrderRefundInsert,
  type OrderRefundInsert,
  type OrderRefundRecord,
} from "../domain/order-refund-record";
import type { OrderRefundRepository } from "../domain/order-refund-repository";

export class InMemoryOrderRefundRepository implements OrderRefundRepository {
  private readonly rows = new Map<string, Map<string, OrderRefundRecord>>();
  private readonly keys = new Set<string>();
  private readonly clock: { now(): Date };

  constructor(deps: { clock?: { now(): Date } } = {}) {
    this.clock = deps.clock ?? { now: () => new Date() };
  }

  insertIfAbsent(record: OrderRefundInsert, tenantId: string, _tx?: unknown): Promise<boolean> {
    try {
      assertOrderRefundInsert(record, tenantId);
      const key = JSON.stringify([tenantId, record.paymentRefundId]);
      if (record.paymentRefundId !== null && this.keys.has(key)) return Promise.resolve(false);
      const bucket = this.rows.get(tenantId) ?? new Map<string, OrderRefundRecord>();
      if (bucket.has(record.id) || [...this.rows.values()].some((rows) => rows.has(record.id))) {
        return Promise.reject(new Error("Duplicate order refund id"));
      }
      bucket.set(record.id, { ...record, recordedAt: this.clock.now() });
      this.rows.set(tenantId, bucket);
      if (record.paymentRefundId !== null) this.keys.add(key);
      return Promise.resolve(true);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  listByOrder(
    tenantId: string,
    orderId: string,
    _tx?: unknown,
  ): Promise<readonly OrderRefundRecord[]> {
    const rows = [...(this.rows.get(tenantId)?.values() ?? [])].filter(
      (row) => row.orderId === orderId,
    );
    rows.sort(
      (a, b) => a.refundedAt.getTime() - b.refundedAt.getTime() || a.id.localeCompare(b.id),
    );
    return Promise.resolve(rows);
  }

  sumCompletedByOrders(
    tenantId: string,
    orderIds: readonly string[],
    _tx?: unknown,
  ): Promise<ReadonlyMap<string, number>> {
    const ids = new Set(orderIds);
    const totals = new Map<string, number>();
    for (const row of this.rows.get(tenantId)?.values() ?? []) {
      if (ids.has(row.orderId))
        totals.set(row.orderId, (totals.get(row.orderId) ?? 0) + row.amountMinor);
    }
    return Promise.resolve(totals);
  }

  sumFor(tenantId: string, orderId: string): number {
    let total = 0;
    for (const row of this.rows.get(tenantId)?.values() ?? []) {
      if (row.orderId === orderId) total += row.amountMinor;
    }
    return total;
  }
}
