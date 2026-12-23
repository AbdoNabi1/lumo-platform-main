import type { RollbackJournal } from "@platform/messaging";
import type { TenantScopedUnitOfWork } from "../application/ports";

/**
 * The transaction context of one {@link InMemoryTenantScopedUnitOfWork} run: a journal of compensations. Every
 * in-memory store handed this context as `tx` registers, per write, how to undo exactly THAT write; rolling back runs
 * only those (newest first), so nothing written by any other execution is ever erased.
 */
export class InMemoryReturnsTransaction implements RollbackJournal {
  private readonly compensations: Array<() => void> = [];

  onRollback(undo: () => void): void {
    this.compensations.push(undo);
  }

  rollback(): void {
    for (const undo of this.compensations.reverse()) undo();
    this.compensations.length = 0;
  }
}

/**
 * In-memory {@link TenantScopedUnitOfWork} with real, scoped rollback (a throw undoes this run's writes) and
 * SERIALISED runs — the in-memory stand-in for the order row lock, so two creates never interleave. A `work` must not
 * start a nested `run` on the same instance. A returned `err` Result is not a rollback (only a throw is).
 */
export class InMemoryTenantScopedUnitOfWork implements TenantScopedUnitOfWork {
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
    const tx = new InMemoryReturnsTransaction();
    try {
      return await work(tx);
    } catch (error) {
      tx.rollback();
      throw error;
    }
  }
}
