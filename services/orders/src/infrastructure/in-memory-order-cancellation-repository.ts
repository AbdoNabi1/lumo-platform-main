import { assertNewCancellation, type OrderCancellation } from "../domain/order-cancellation";
import type { OrderCancellationRepository } from "../domain/order-cancellation-repository";

export class InMemoryOrderCancellationRepository implements OrderCancellationRepository {
  private readonly rows = new Map<string, OrderCancellation>();

  async insertIfAbsent(row: OrderCancellation, tenantId: string): Promise<boolean> {
    await Promise.resolve();
    assertNewCancellation(row);
    const key = JSON.stringify([tenantId, row.orderId]);
    if (this.rows.has(key)) return false;
    this.rows.set(key, row);
    return true;
  }

  findByOrder(orderId: string, tenantId: string): Promise<OrderCancellation | null> {
    return Promise.resolve(this.rows.get(JSON.stringify([tenantId, orderId])) ?? null);
  }
}
