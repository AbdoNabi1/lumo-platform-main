import { runInTenantTransaction, type Database, type TransactionOptions } from "@platform/db";
import type { TenantUnitOfWork } from "../application/ports/tenant-unit-of-work";

/**
 * Production `TenantUnitOfWork`: one Prisma interactive transaction per run whose FIRST statement is
 * `set_config('app.tenant_id', tenant, true)` (`runInTenantTransaction`), so every item/reservation/outbox/history
 * statement inside it runs with the tenant applied. A rejecting `work` rolls the transaction back. Deliberately
 * NOT the unscoped `PrismaUnitOfWork`, whose `run` has no tenant.
 */
export class PrismaTenantUnitOfWork implements TenantUnitOfWork {
  private readonly prisma: Database;
  private readonly options: TransactionOptions | undefined;

  /** `options` (optional) are forwarded to every transaction; omitted = Prisma's defaults, as before. */
  constructor(prisma: Database, options?: TransactionOptions) {
    this.prisma = prisma;
    this.options = options;
  }

  run<T>(tenantId: string, work: (tx: unknown) => Promise<T>): Promise<T> {
    return runInTenantTransaction(this.prisma, tenantId, (tx) => work(tx), this.options);
  }
}
