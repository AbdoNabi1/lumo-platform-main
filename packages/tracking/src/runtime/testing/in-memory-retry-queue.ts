/**
 * An in-memory `DeliveryRetryQueuePort` with the REAL contract, for tests: one row per (tenant, event,
 * destination), leases, a lease token on every claim, settlement fenced by that token, and a transactional
 * `appendWithIntents` that shares its record store with the test's record writer.
 *
 * Failure injection (`failAppend`, `failOnce`) is how tests play "the queue is unreachable at exactly this call".
 */

import type { DestinationKey } from "../../delivery/destination";
import type { EventRecord } from "../../inspector/event-record";
import {
  planStoredResume,
  type AppendWithIntentsOutcome,
  type ClaimedRetryEntry,
  type DeliveryRetryEntry,
  type DeliveryRetryKey,
  type DeliveryRetryQueuePort,
  type StoredDestinationLookup,
} from "../delivery-retry";

export type RetryRow = { -readonly [K in keyof DeliveryRetryEntry]: DeliveryRetryEntry[K] } & {
  status: "pending" | "delivered" | "dead_lettered";
  reason: string | null;
  leaseToken: string | null;
};

type FailableCall = "markDelivered" | "reschedule" | "markDeadLettered" | "release";

export class InMemoryRetryQueue implements DeliveryRetryQueuePort {
  readonly rows = new Map<string, RetryRow>();
  /** The next `appendWithIntents` throws (and writes nothing): the queue/record store is unreachable. */
  failAppend = false;
  /** Each named call throws once, then works again. */
  readonly failOnce = new Set<FailableCall>();
  /** Every `release` call, as the claims it was given. */
  readonly released: ClaimedRetryEntry[][] = [];
  private claims = 0;

  constructor(private readonly store: Map<string, EventRecord>) {}

  private static idOf(key: DeliveryRetryKey): string {
    return `${key.tenantId}|${key.eventId}|${key.destination}`;
  }

  private maybeFail(call: FailableCall): void {
    if (this.failOnce.delete(call)) throw new Error(`queue down (${call})`);
  }

  rowOf(key: DeliveryRetryKey): RetryRow | undefined {
    return this.rows.get(InMemoryRetryQueue.idOf(key));
  }

  appendWithIntents(input: {
    readonly record: EventRecord;
    readonly intents: readonly DeliveryRetryEntry[];
    readonly leaseToken: string;
    readonly at: Date;
    readonly lookup: StoredDestinationLookup;
  }): Promise<AppendWithIntentsOutcome> {
    if (this.failAppend) return Promise.reject(new Error("queue down"));
    const { record, intents, leaseToken, at, lookup } = input;
    const recordKey = `${record.tenantId}|${record.eventId}`;
    const stored = this.store.get(recordKey);

    if (stored === undefined) {
      this.store.set(recordKey, record);
      for (const entry of intents) {
        this.rows.set(InMemoryRetryQueue.idOf(entry), {
          ...entry,
          status: "pending",
          reason: null,
          leaseToken,
        });
      }
      return Promise.resolve({ kind: "appended" });
    }

    const existing: DestinationKey[] = [...this.rows.values()]
      .filter((row) => row.tenantId === record.tenantId && row.eventId === record.eventId)
      .map((row) => row.destination);
    const plan = planStoredResume({ record: stored, existing, lookup, at });
    for (const entry of plan.create) {
      this.rows.set(InMemoryRetryQueue.idOf(entry), {
        ...entry,
        status: "pending",
        reason: null,
        leaseToken: null,
      });
    }
    for (const { reason, ...entry } of plan.unavailable) {
      this.rows.set(InMemoryRetryQueue.idOf(entry), {
        ...entry,
        status: "dead_lettered",
        reason,
        leaseToken: null,
      });
    }
    return Promise.resolve({
      kind: "duplicate",
      record: stored,
      backfilled: plan.create.length,
      unavailable: plan.unavailable.map(({ destination, reason }) => ({ destination, reason })),
    });
  }

  claimDue(input: {
    limit: number;
    now: Date;
    leaseMs: number;
  }): Promise<readonly ClaimedRetryEntry[]> {
    const due = [...this.rows.values()]
      .filter((row) => row.status === "pending" && row.nextRetryAt.getTime() <= input.now.getTime())
      .sort((a, b) => a.nextRetryAt.getTime() - b.nextRetryAt.getTime())
      .slice(0, input.limit);
    this.claims += 1;
    const token = `claim-${String(this.claims)}`;
    const out = due.map((row) => ({ ...row, leaseToken: token }));
    for (const row of due) {
      row.nextRetryAt = new Date(input.now.getTime() + input.leaseMs);
      row.leaseToken = token;
    }
    return Promise.resolve(out);
  }

  private fenced(key: DeliveryRetryKey, leaseToken: string): RetryRow | null {
    const row = this.rows.get(InMemoryRetryQueue.idOf(key));
    return row !== undefined && row.status === "pending" && row.leaseToken === leaseToken
      ? row
      : null;
  }

  markDelivered(key: DeliveryRetryKey, leaseToken: string): Promise<boolean> {
    this.maybeFail("markDelivered");
    const row = this.fenced(key, leaseToken);
    if (row === null) return Promise.resolve(false);
    row.status = "delivered";
    row.leaseToken = null;
    return Promise.resolve(true);
  }

  reschedule(
    key: DeliveryRetryKey,
    leaseToken: string,
    change: { attempts: number; nextRetryAt: Date; lastError: string | null },
  ): Promise<boolean> {
    this.maybeFail("reschedule");
    const row = this.fenced(key, leaseToken);
    if (row === null) return Promise.resolve(false);
    Object.assign(row, change);
    row.leaseToken = null;
    return Promise.resolve(true);
  }

  markDeadLettered(key: DeliveryRetryKey, leaseToken: string, reason: string): Promise<boolean> {
    this.maybeFail("markDeadLettered");
    const row = this.fenced(key, leaseToken);
    if (row === null) return Promise.resolve(false);
    row.status = "dead_lettered";
    row.reason = reason;
    row.leaseToken = null;
    return Promise.resolve(true);
  }

  release(claims: readonly ClaimedRetryEntry[], at: Date): Promise<void> {
    this.maybeFail("release");
    this.released.push([...claims]);
    for (const claim of claims) {
      const row = this.fenced(claim, claim.leaseToken);
      if (row === null) continue;
      row.nextRetryAt = at;
      row.leaseToken = null;
    }
    return Promise.resolve();
  }

  /** The single row, for tests about one destination of one event. */
  only(): RetryRow {
    expectOne(this.rows.size);
    return [...this.rows.values()][0]!;
  }
}

function expectOne(size: number): void {
  if (size !== 1) throw new Error(`expected exactly one retry row, found ${String(size)}`);
}
