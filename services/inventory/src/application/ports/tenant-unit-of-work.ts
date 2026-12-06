/**
 * A per-execution, tenant-scoped transaction for the staff stock writes (A2.1). Unlike the global
 * `TransactionalUnitOfWork`, the tenant is applied BEFORE `work` runs, so row-level security sees it for every
 * statement (item saves, reservation rows, outbox append and the history append all share this transaction).
 */
export interface TenantUnitOfWork {
  /**
   * Throwing rolls back EVERY write made inside (items, reservations, history, outbox). `tx` is the adapter's
   * context, opaque to use cases.
   */
  run<T>(tenantId: string, work: (tx: unknown) => Promise<T>): Promise<T>;
}
