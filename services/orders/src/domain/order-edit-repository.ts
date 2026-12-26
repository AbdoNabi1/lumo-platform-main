import type { OrderEdit } from "./order-edit-record";

/** Persistence port for {@link OrderEdit}. ADR-0014: `tenantId` per call; writes need the unit of work's `tx`. */
export interface OrderEditRepository {
  /** `false` = this attempt is already stored; nothing was written. */
  insertIfAbsent(row: OrderEdit, tenantId: string, tx: unknown): Promise<boolean>;
  findByAttempt(attemptId: string, tenantId: string, tx?: unknown): Promise<OrderEdit | null>;
  /** The edits of one order, oldest first. */
  listByOrder(orderId: string, tenantId: string, tx?: unknown): Promise<readonly OrderEdit[]>;
}
