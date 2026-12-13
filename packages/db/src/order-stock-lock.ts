import { setTenantScope, type TransactionClient } from "./transaction";

/**
 * Order event types that make an order "not open". Mirrors `NOT_OPEN_EVENT_TYPES`
 * (`services/orders/src/domain/order-statuses.ts`); `packages/db` cannot import `@platform/orders`, so a parity test in
 * `@platform/admin` (`order-stock-lock.parity.test.ts`) pins this list to `isOpenOrder` for every event type.
 */
export const ORDER_NOT_OPEN_EVENT_TYPES = ["cancelled", "closed"] as const;

/** How long a waiter on the order row gives up (Postgres `55P03` lock_not_available), so a stuck holder is retryable. */
export const ORDER_STOCK_LOCK_TIMEOUT_MS = 15_000;

export interface OrderStockLock {
  /** The order row exists for this tenant (and is now locked FOR UPDATE until the transaction ends). */
  readonly exists: boolean;
  /** No `cancelled`/`closed` event — read AFTER the lock, so a cancellation committed while we waited is seen. */
  readonly open: boolean;
}

export interface OrderStockLockOptions {
  /** Test seam: a short timeout makes the lock-timeout path provable without sleeping. */
  readonly lockTimeoutMs?: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * FIRST statement of every stock-affecting transaction for one order (dispatch persistence, the dispatch consumer,
 * the reconciler, cancellation cleanup, manual mark-shipped): `SELECT … FOR UPDATE` on `orders.orders`, so these paths
 * serialise with an Orders cancellation (which updates the order row) and with each other. Idempotent inside one
 * transaction: re-locking the same row is a no-op.
 *
 * - A non-UUID `orderId` can name no order → `{ exists: false, open: false }` with NO query.
 * - The tenant scope is set here first: `PrismaUnitOfWork` transactions set none, and an RLS-enforcing role would
 *   otherwise see zero order rows and lock nothing.
 * - `lock_timeout` is transaction-local, so a stuck holder surfaces as a retryable `55P03` instead of an unbounded wait.
 * - Raw SQL is outside the tenant-where guard: the tenant predicate is explicit in both statements.
 *
 * Deadlock rule for callers: take this lock first, save inventory rows in ascending `itemId` order, save the
 * fulfilment last.
 */
export async function lockOrderForStock(
  tx: TransactionClient,
  tenantId: string,
  orderId: string,
  options: OrderStockLockOptions = {},
): Promise<OrderStockLock> {
  if (!UUID.test(orderId)) return { exists: false, open: false };
  await setTenantScope(tx, tenantId);
  const timeout = String(options.lockTimeoutMs ?? ORDER_STOCK_LOCK_TIMEOUT_MS);
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${timeout}, true)`;
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "orders"."orders"
    WHERE "tenant_id" = ${tenantId} AND "id" = ${orderId}::uuid
    FOR UPDATE`;
  if (rows.length !== 1) return { exists: false, open: false };
  // READ COMMITTED (the Prisma/Postgres default): a cancellation committed while we waited is visible here.
  const closed = await tx.$queryRaw<{ n: number | bigint }[]>`
    SELECT count(*) AS n FROM "orders"."order_events"
    WHERE "tenant_id" = ${tenantId} AND "order_id" = ${orderId}::uuid
      AND "type" = ANY(${[...ORDER_NOT_OPEN_EVENT_TYPES]}::text[])`;
  return { exists: true, open: Number(closed[0]?.n ?? 0) === 0 };
}
