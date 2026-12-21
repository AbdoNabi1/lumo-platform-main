import type { ReturnRequest } from "./return-request";

/** Persistence port for {@link ReturnRequest}. Implemented in infrastructure. The optional `tx` scopes the call to the caller's transaction (ADR-0003). ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface ReturnRequestRepository {
  save(returnRequest: ReturnRequest, tenantId: string, tx?: unknown): Promise<void>;
  /** A non-UUID id can name no row: `null`, never a database error. */
  findById(id: string, tenantId: string, tx?: unknown): Promise<ReturnRequest | null>;
  /**
   * The NEWEST return request opened for an order (Phase A.30 admin Order Detail panel): `createdAt` descending, id
   * descending. Alias-aware: matches `lower(btrim(order_ref))` of the tenant's rows, never casts legacy text to a uuid.
   */
  findByOrderRef(orderRef: string, tenantId: string, tx?: unknown): Promise<ReturnRequest | null>;
  /** Every return request of an order, ascending `createdAt` then id; alias-aware as {@link findByOrderRef}; `[]` if none. */
  listByOrder(orderRef: string, tenantId: string, tx?: unknown): Promise<readonly ReturnRequest[]>;
  /** The request stored under a create-replay key (unique per tenant), or `null`. */
  findBySubmissionKey(key: string, tenantId: string, tx?: unknown): Promise<ReturnRequest | null>;
}
