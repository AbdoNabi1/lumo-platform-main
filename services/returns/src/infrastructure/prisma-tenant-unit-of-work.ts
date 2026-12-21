import { runInTenantTransaction, type Database, type TransactionOptions } from "@platform/db";
import type { TenantScopedUnitOfWork } from "../application/ports";

/**
 * Returns' own production {@link TenantScopedUnitOfWork}: one Prisma interactive transaction per run whose FIRST
 * statement is `set_config('app.tenant_id', tenant, true)`, so every statement inside runs with the tenant applied.
 * Deliberately NOT the unscoped `PrismaUnitOfWork`. `apps/admin` normally passes Inventory's identical unit of work
 * instead (one transaction machinery); this one serves a graph that has none, with the options the order lock needs
 * (a 15 s lock wait would outlive Prisma's default 5 s transaction timeout).
 */
export class PrismaTenantUnitOfWork implements TenantScopedUnitOfWork {
  private readonly prisma: Database;
  private readonly options: TransactionOptions | undefined;

  constructor(prisma: Database, options?: TransactionOptions) {
    this.prisma = prisma;
    this.options = options;
  }

  run<T>(tenantId: string, work: (tx: unknown) => Promise<T>): Promise<T> {
    return runInTenantTransaction(this.prisma, tenantId, (tx) => work(tx), this.options);
  }
}

/** The options create/accept need: they hold the 15 s order lock, so Prisma's default 5 s would abort them. */
export const RETURNS_TRANSACTION_OPTIONS: TransactionOptions = {
  timeoutMs: 30_000,
  maxWaitMs: 10_000,
};
