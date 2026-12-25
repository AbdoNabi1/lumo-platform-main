import type { OrderCancellation } from "./order-cancellation";

/** Persistence port for {@link OrderCancellation}. ADR-0014: `tenantId` per call; writes need the unit of work's `tx`. */
export interface OrderCancellationRepository {
  /** `false` = this order already has one; nothing was written. */
  insertIfAbsent(row: OrderCancellation, tenantId: string, tx: unknown): Promise<boolean>;
  findByOrder(orderId: string, tenantId: string, tx?: unknown): Promise<OrderCancellation | null>;
}
