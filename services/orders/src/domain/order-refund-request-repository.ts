import type { OrderRefundRequest } from "./order-refund-request";

/** Persistence port for {@link OrderRefundRequest}. ADR-0014: `tenantId` per call; writes need the unit of work's `tx`. */
export interface OrderRefundRequestRepository {
  /** `false` = this attempt id or refund key is already stored; nothing was written. */
  insertIfAbsent(request: OrderRefundRequest, tenantId: string, tx: unknown): Promise<boolean>;
  findById(id: string, tenantId: string, tx?: unknown): Promise<OrderRefundRequest | null>;
  findByKey(refundKey: string, tenantId: string, tx?: unknown): Promise<OrderRefundRequest | null>;
  /** Oldest first. */
  listByOrder(
    orderId: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly OrderRefundRequest[]>;
  /** Compare-and-set: open or void -> done, open -> void. `false` = nothing changed. */
  settle(
    id: string,
    to: "done" | "void",
    at: Date,
    tenantId: string,
    tx: unknown,
  ): Promise<boolean>;
  /** How many units of each line really went back in stock. Throws for a line that was not asked to. */
  recordRestocked(
    id: string,
    lines: readonly { readonly orderItemId: string; readonly quantity: number }[],
    tenantId: string,
    tx: unknown,
  ): Promise<void>;
}
