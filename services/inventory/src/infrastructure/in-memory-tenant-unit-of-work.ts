import type { RollbackJournal } from "@platform/messaging";
import type { TenantUnitOfWork } from "../application/ports/tenant-unit-of-work";

/**
 * The transaction context of one `InMemoryTenantUnitOfWork` run — a journal of compensations. Every in-memory store
 * that is handed this context as `tx` (items, history, outbox) registers, per write, how to undo exactly THAT write.
 * Rolling back runs only these compensations (newest first), so nothing written by any other execution — another
 * tenant's reservation, a warehouse event, a concurrent staff write — can be erased by this run's failure.
 */
export class InMemoryTransaction implements RollbackJournal {
  private readonly compensations: Array<() => void> = [];

  onRollback(undo: () => void): void {
    this.compensations.push(undo);
  }

  /** Runs the registered compensations, newest first. Called once, by the unit of work, when its work threw. */
  rollback(): void {
    for (const undo of this.compensations.reverse()) undo();
    this.compensations.length = 0;
  }
}

/**
 * Registers `undo` on `tx` when it is an in-memory transaction (a journal); a no-op for the global unit of work's
 * `undefined` context and for any foreign `tx`, whose writes are autocommitted and never undone.
 */
export function journalWrite(tx: unknown, undo: () => void): void {
  if (tx instanceof InMemoryTransaction) tx.onRollback(undo);
}

/**
 * In-memory `TenantUnitOfWork` with real, SCOPED rollback: `work` receives a fresh `InMemoryTransaction`; the stores
 * record an undo per write made through it, and when `work` throws only those undos run and the error is rethrown.
 * So in-memory tests prove the same atomicity as the Prisma transaction without a whole-store snapshot that could
 * overwrite work completed concurrently by other executions (the reserve/release/commit and warehouse flows write
 * outside this unit of work). Staff runs are also SERIALISED (promise chain), so two staff writes never interleave;
 * consequently a `work` must not start a nested `run` on the same instance. A returned `err` Result is not a
 * rollback (only a throw is).
 *
 * Limit (in-memory/dev only): a row first written by this run and then overwritten by another execution before this
 * run fails is left as the other execution wrote it — there is no row lock here; Prisma uses real locks/versions.
 */
export class InMemoryTenantUnitOfWork implements TenantUnitOfWork {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(_tenantId: string, work: (tx: unknown) => Promise<T>): Promise<T> {
    const result = this.tail.then(() => this.execute(work));
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async execute<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
    const tx = new InMemoryTransaction();
    try {
      return await work(tx);
    } catch (error) {
      tx.rollback();
      throw error;
    }
  }
}
