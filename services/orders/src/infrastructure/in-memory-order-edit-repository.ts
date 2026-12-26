import { assertNewOrderEdit, type OrderEdit } from "../domain/order-edit-record";
import type { OrderEditRepository } from "../domain/order-edit-repository";

export class InMemoryOrderEditRepository implements OrderEditRepository {
  private readonly rows = new Map<string, OrderEdit>();

  async insertIfAbsent(row: OrderEdit, tenantId: string): Promise<boolean> {
    await Promise.resolve();
    assertNewOrderEdit(row);
    const key = JSON.stringify([tenantId, row.attemptId]);
    if (this.rows.has(key)) return false;
    this.rows.set(key, structuredClone(row));
    return true;
  }

  findByAttempt(attemptId: string, tenantId: string): Promise<OrderEdit | null> {
    const row = this.rows.get(JSON.stringify([tenantId, attemptId]));
    return Promise.resolve(row === undefined ? null : structuredClone(row));
  }

  listByOrder(orderId: string, tenantId: string): Promise<readonly OrderEdit[]> {
    const rows = [...this.rows]
      .filter(
        ([key, row]) =>
          row.orderId === orderId && key === JSON.stringify([tenantId, row.attemptId]),
      )
      .map(([, row]) => structuredClone(row))
      .sort(
        (a, b) =>
          a.createdAt.getTime() - b.createdAt.getTime() || a.attemptId.localeCompare(b.attemptId),
      );
    return Promise.resolve(rows);
  }
}
