import type { RefundedUnits } from "../domain/order-item";
import {
  assertNewRefundRequest,
  refundedUnitsOf,
  refundRequestMayMove,
  type OrderRefundRequest,
  type RefundRequestState,
} from "../domain/order-refund-request";
import type { OrderRefundRequestRepository } from "../domain/order-refund-request-repository";

export class InMemoryOrderRefundRequestRepository implements OrderRefundRequestRepository {
  private readonly rows = new Map<string, OrderRefundRequest[]>();

  async insertIfAbsent(request: OrderRefundRequest, tenantId: string): Promise<boolean> {
    await Promise.resolve();
    assertNewRefundRequest(request);
    const rows = this.of(tenantId);
    if (rows.some((row) => row.id === request.id || row.refundKey === request.refundKey)) {
      return false;
    }
    this.rows.set(tenantId, [...rows, request]);
    return true;
  }

  findById(id: string, tenantId: string): Promise<OrderRefundRequest | null> {
    return Promise.resolve(this.of(tenantId).find((row) => row.id === id) ?? null);
  }

  findByKey(refundKey: string, tenantId: string): Promise<OrderRefundRequest | null> {
    return Promise.resolve(this.of(tenantId).find((row) => row.refundKey === refundKey) ?? null);
  }

  listByOrder(orderId: string, tenantId: string): Promise<readonly OrderRefundRequest[]> {
    return Promise.resolve(
      this.of(tenantId)
        .filter((row) => row.orderId === orderId)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id)),
    );
  }

  /** The offline readers' source: the units one order's requests took, by line id. */
  unitsFor(
    tenantId: string,
    orderId: string,
    states?: readonly RefundRequestState[],
  ): ReadonlyMap<string, RefundedUnits> {
    return refundedUnitsOf(
      this.of(tenantId).filter((row) => row.orderId === orderId),
      states,
    );
  }

  settle(id: string, to: "done" | "void", at: Date, tenantId: string): Promise<boolean> {
    const rows = this.of(tenantId);
    const row = rows.find((one) => one.id === id);
    if (row === undefined || !refundRequestMayMove(row.state, to)) return Promise.resolve(false);
    this.rows.set(
      tenantId,
      rows.map((one) => (one === row ? { ...row, state: to, settledAt: at } : one)),
    );
    return Promise.resolve(true);
  }

  async recordRestocked(
    id: string,
    lines: readonly { readonly orderItemId: string; readonly quantity: number }[],
    tenantId: string,
  ): Promise<void> {
    await Promise.resolve();
    for (const { orderItemId, quantity } of lines) {
      const row = this.of(tenantId).find((one) => one.id === id);
      const asked = row?.lines.find(
        (line) => line.orderItemId === orderItemId && line.restock !== undefined,
      );
      if (row === undefined || asked?.restock === undefined) {
        throw new Error("the refund line has no restock to record");
      }
      const done = { ...asked, restock: { ...asked.restock, quantity } };
      const changed = { ...row, lines: row.lines.map((line) => (line === asked ? done : line)) };
      this.rows.set(
        tenantId,
        this.of(tenantId).map((one) => (one === row ? changed : one)),
      );
    }
  }

  private of(tenantId: string): readonly OrderRefundRequest[] {
    return this.rows.get(tenantId) ?? [];
  }
}
