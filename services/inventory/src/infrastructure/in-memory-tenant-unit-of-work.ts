import type { InMemoryOutboxStore } from "@platform/messaging";
import type { TenantUnitOfWork } from "../application/ports/tenant-unit-of-work";

/** An in-memory store that can be rolled back: `capture()` returns the function restoring the captured state. */
export interface SnapshotParticipant {
  capture(): () => void;
}

/** Makes the in-memory outbox part of the rollback (`snapshot()` + the additive `restore()`). */
export function outboxParticipant(store: InMemoryOutboxStore): SnapshotParticipant {
  return {
    capture: () => {
      const entries = store.snapshot();
      return () => store.restore(entries);
    },
  };
}

/**
 * In-memory `TenantUnitOfWork` with real rollback: every participant is captured before `work`; when `work`
 * throws, the participants are restored in reverse order and the error is rethrown, so in-memory tests prove the
 * same atomicity as the Prisma transaction. Runs are SERIALISED (promise chain) so one run's restore can never
 * clobber another run's writes; consequently a `work` must not start a nested `run` on the same instance. The
 * `tx` handed to `work` is a fresh `{}` per run. A returned `err` Result is not a rollback (only a throw is).
 */
export class InMemoryTenantUnitOfWork implements TenantUnitOfWork {
  private readonly participants: readonly SnapshotParticipant[];
  private tail: Promise<unknown> = Promise.resolve();

  constructor(participants: readonly SnapshotParticipant[]) {
    this.participants = participants;
  }

  run<T>(_tenantId: string, work: (tx: unknown) => Promise<T>): Promise<T> {
    const result = this.tail.then(() => this.execute(work));
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async execute<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
    const restorers = this.participants.map((participant) => participant.capture());
    try {
      return await work({});
    } catch (error) {
      for (const restore of restorers.reverse()) restore();
      throw error;
    }
  }
}
