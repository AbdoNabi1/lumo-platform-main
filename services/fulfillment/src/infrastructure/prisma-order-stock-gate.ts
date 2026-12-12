import { lockOrderForStock, setTenantScope, type TransactionClient } from "@platform/db";
import type { OrderLockState, OrderStockGatePort } from "../application/ports";

/**
 * Production {@link OrderStockGatePort} over `@platform/db`'s shared helpers (infrastructure layer,
 * like the Prisma repositories that already import `@platform/db`): `scope` is `setTenantScope`,
 * `lock` is `lockOrderForStock` — `SELECT … FROM orders.orders WHERE tenant_id AND id FOR UPDATE`
 * with a transaction-local `lock_timeout`, then the openness read under the lock.
 */
export class PrismaOrderStockGate implements OrderStockGatePort {
  private readonly lockTimeoutMs: number | undefined;

  /** `lockTimeoutMs` is a test seam (a short timeout proves the lock-timeout retry without waiting 15 s). */
  constructor(options: { readonly lockTimeoutMs?: number } = {}) {
    this.lockTimeoutMs = options.lockTimeoutMs;
  }

  async scope(tenantId: string, tx: unknown): Promise<void> {
    await setTenantScope(tx as TransactionClient, tenantId);
  }

  lock(orderRef: string, tenantId: string, tx: unknown): Promise<OrderLockState> {
    return lockOrderForStock(
      tx as TransactionClient,
      tenantId,
      orderRef,
      this.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: this.lockTimeoutMs },
    );
  }
}
