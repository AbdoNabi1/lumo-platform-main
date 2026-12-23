import type { UnreadableReturn } from "./return-capacity";
import type { ReturnRequest } from "./return-request";

/** An order's returns split into the rows that hydrate and the rows that do not (named, never guessed at). */
export interface ReturnListing {
  readonly returns: readonly ReturnRequest[];
  readonly unreadable: readonly UnreadableReturn[];
}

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
  /**
   * Every return request of an order, ascending `createdAt` then id; alias-aware as {@link findByOrderRef}; `[]` if none.
   * Strict: a stored row that cannot be hydrated THROWS (it is never silently omitted from a caller that counts units).
   */
  listByOrder(orderRef: string, tenantId: string, tx?: unknown): Promise<readonly ReturnRequest[]>;
  /**
   * Same read, tolerant: rows that cannot be hydrated come back as `unreadable` (id + order ref only) so the plural read
   * and the capacity rule can surface and block on them instead of losing the whole list.
   */
  listByOrderTolerant(orderRef: string, tenantId: string, tx?: unknown): Promise<ReturnListing>;
  /** The request stored under a create-replay key (unique per tenant), or `null`. */
  findBySubmissionKey(key: string, tenantId: string, tx?: unknown): Promise<ReturnRequest | null>;
}
