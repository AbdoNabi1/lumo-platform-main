import type { OrderRefundInsert, OrderRefundRecord } from "./order-refund-record";

export interface OrderRefundRepository {
  insertIfAbsent(record: OrderRefundInsert, tenantId: string, tx?: unknown): Promise<boolean>;
  listByOrder(
    tenantId: string,
    orderId: string,
    tx?: unknown,
  ): Promise<readonly OrderRefundRecord[]>;
  sumCompletedByOrders(
    tenantId: string,
    orderIds: readonly string[],
    tx?: unknown,
  ): Promise<ReadonlyMap<string, number>>;
}
