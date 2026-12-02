import type { OutboxEntry } from "./outbox-entry";
import type { OutboxStore } from "./outbox-store";

/**
 * What an in-memory transaction context offers so that writes made through it can be undone on rollback:
 * `onRollback(undo)` registers a compensation that the in-memory unit of work runs if (and only if) its work throws.
 */
export interface RollbackJournal {
  onRollback(undo: () => void): void;
}

/** True when `tx` is an in-memory transaction context that records compensations. */
export function isRollbackJournal(tx: unknown): tx is RollbackJournal {
  return (
    typeof tx === "object" &&
    tx !== null &&
    typeof (tx as { onRollback?: unknown }).onRollback === "function"
  );
}

/**
 * In-memory `OutboxStore` for local development and tests. Not for production (no durability) — production
 * uses a Prisma adapter that appends within the aggregate's transaction.
 *
 * Rollback is SCOPED: when the `tx` handed to `append` is a `RollbackJournal`, the appended entries are
 * registered for removal (by id) if that transaction rolls back. Entries appended by any other execution are
 * never touched. A plain/absent `tx` is ignored (autocommit).
 */
export class InMemoryOutboxStore implements OutboxStore<unknown> {
  private readonly entries: OutboxEntry[] = [];

  async append(entries: readonly OutboxEntry[], tx: unknown): Promise<void> {
    this.entries.push(...entries);
    if (isRollbackJournal(tx)) {
      tx.onRollback(() => this.remove(entries));
    }
  }

  async fetchPending(limit: number): Promise<readonly OutboxEntry[]> {
    return this.entries.filter((entry) => entry.status === "pending").slice(0, limit);
  }

  async markPublished(ids: readonly string[], publishedAt: string): Promise<void> {
    const idSet = new Set(ids);
    for (let index = 0; index < this.entries.length; index += 1) {
      const entry = this.entries[index];
      if (entry !== undefined && entry.status === "pending" && idSet.has(entry.id)) {
        this.entries[index] = { ...entry, status: "published", publishedAt };
      }
    }
  }

  /** Test/inspection helper — a snapshot of all entries. */
  snapshot(): readonly OutboxEntry[] {
    return [...this.entries];
  }

  /**
   * Removes exactly these entry objects, matched by identity (the compensation of a rolled-back `append`; also lets
   * a test drop its seeding rows). Identity, not id: two different appends may legitimately carry the same entry id
   * and an unrelated one must survive. An entry already replaced by `markPublished` is no longer matched (a
   * delivered message cannot be recalled). Additive: nothing in the production outbox path calls it.
   */
  remove(entries: readonly OutboxEntry[]): void {
    const targets = new Set<OutboxEntry>(entries);
    for (let index = this.entries.length - 1; index >= 0; index -= 1) {
      const entry = this.entries[index];
      if (entry !== undefined && targets.has(entry)) this.entries.splice(index, 1);
    }
  }
}
