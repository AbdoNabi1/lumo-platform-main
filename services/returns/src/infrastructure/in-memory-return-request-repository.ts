import type { EventContext, OutboxWriter } from "@platform/messaging";
import { isRollbackJournal } from "@platform/messaging";
import { ConcurrencyError } from "@platform/utils";
import type { ReturnRequest } from "../domain/return-request";
import type { ReturnListing, ReturnRequestRepository } from "../domain/return-request-repository";
import {
  ReturnRequestMapper,
  type AttemptRow,
  type ReturnRequestRow,
} from "./return-request.mapper";

export interface InMemoryReturnRequestRepositoryDeps {
  readonly outbox: OutboxWriter;
  readonly context: EventContext;
  /** Stamps `createdAt` on an aggregate saved without one (the database default `now()`); defaults to the system clock. */
  readonly now?: () => Date;
}

interface StoredReturn {
  readonly row: ReturnRequestRow;
  readonly attempts: readonly AttemptRow[];
}

/**
 * In-memory `ReturnRequestRepository`: a MAPPER-BACKED store, exactly like the Prisma one — every save writes the
 * mapped row + attempt rows and every read rebuilds a fresh aggregate through {@link ReturnRequestMapper}. So it
 * reproduces what an in-memory object store cannot: columns that are or are not persisted (the old items omission),
 * the `version` compare-and-swap (`ConcurrencyError`), the unique `(tenant, submission_key)` index, ordering ties and
 * the alias match. When `tx` is a rollback journal (the in-memory tenant unit of work) every write registers an undo
 * restoring the prior snapshot. ADR-0014 (WP-10, T10.3): keyed by `(tenantId, id)`.
 */
export class InMemoryReturnRequestRepository implements ReturnRequestRepository {
  private readonly store = new Map<string, Map<string, StoredReturn>>();
  private readonly outbox: OutboxWriter;
  private readonly context: EventContext;
  private readonly now: () => Date;
  private lastCreatedAt = 0;

  constructor(deps: InMemoryReturnRequestRepositoryDeps) {
    this.outbox = deps.outbox;
    this.context = deps.context;
    this.now = deps.now ?? (() => new Date());
  }

  async save(returnRequest: ReturnRequest, tenantId: string, tx?: unknown): Promise<void> {
    const bucket = this.bucket(tenantId);
    const id = returnRequest.id.toString();
    const existing = bucket.get(id);
    const rowFromAggregate = ReturnRequestMapper.toRow(returnRequest, tenantId);

    if (returnRequest.version === 0) {
      if (existing !== undefined) {
        throw new Error(`ReturnRequest ${id} already exists (primary key violation)`);
      }
      const key = returnRequest.submission?.key;
      if (key !== undefined && this.findKey(tenantId, key) !== undefined) {
        // the unique partial index (tenant_id, submission_key): the same signal Prisma's P2002 maps to
        throw new ConcurrencyError(
          `ReturnRequest ${id} submission key collided with a concurrent create`,
        );
      }
    } else {
      if (existing === undefined || existing.row.version !== returnRequest.version) {
        throw new ConcurrencyError(
          `ReturnRequest ${id} was modified concurrently (expected version ${returnRequest.version})`,
        );
      }
    }

    const row: ReturnRequestRow = {
      ...(rowFromAggregate as unknown as ReturnRequestRow),
      // create path: a fresh row is version 1 (toRow); update path: increment
      version: existing === undefined ? 1 : existing.row.version + 1,
      createdAt: existing?.row.createdAt ?? rowFromAggregate.createdAt ?? this.stamp(),
      // never rewritten by an update, exactly like the Prisma update `data`
      submissionKey:
        existing === undefined ? rowFromAggregate.submissionKey : existing.row.submissionKey,
      submissionDigest:
        existing === undefined ? rowFromAggregate.submissionDigest : existing.row.submissionDigest,
      orderRef: existing?.row.orderRef ?? rowFromAggregate.orderRef,
    };
    const known = new Set((existing?.attempts ?? []).map((a) => a.id));
    const attempts: AttemptRow[] = [
      ...(existing?.attempts ?? []),
      ...ReturnRequestMapper.toAttemptRows(returnRequest, tenantId)
        .filter((a) => !known.has(a.id))
        .map((a) => ({
          id: a.id,
          kind: a.kind,
          outcome: a.outcome,
          reference: a.reference,
          occurredAt: a.occurredAt,
        })),
    ];
    bucket.set(id, { row: structuredClone(row), attempts });
    if (isRollbackJournal(tx)) {
      tx.onRollback(() => {
        if (existing === undefined) bucket.delete(id);
        else bucket.set(id, existing);
      });
    }
    await this.outbox.write(returnRequest.pullDomainEvents(), { ...this.context, tenantId }, tx);
  }

  findById(id: string, tenantId: string): Promise<ReturnRequest | null> {
    const stored = this.store.get(tenantId)?.get(id);
    return Promise.resolve(stored === undefined ? null : this.hydrate(stored));
  }

  findBySubmissionKey(key: string, tenantId: string): Promise<ReturnRequest | null> {
    const stored = this.findKey(tenantId, key);
    return Promise.resolve(stored === undefined ? null : this.hydrate(stored));
  }

  findByOrderRef(orderRef: string, tenantId: string): Promise<ReturnRequest | null> {
    const matches = this.matching(orderRef, tenantId);
    const newest = matches[matches.length - 1];
    return Promise.resolve(newest === undefined ? null : this.hydrate(newest));
  }

  listByOrder(orderRef: string, tenantId: string): Promise<readonly ReturnRequest[]> {
    try {
      return Promise.resolve(
        this.matching(orderRef, tenantId).map((stored) => this.hydrate(stored)),
      );
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  listByOrderTolerant(orderRef: string, tenantId: string): Promise<ReturnListing> {
    const returns: ReturnRequest[] = [];
    const unreadable: { returnId: string; orderRef: string }[] = [];
    for (const stored of this.matching(orderRef, tenantId)) {
      try {
        returns.push(this.hydrate(stored));
      } catch {
        unreadable.push({ returnId: stored.row.id, orderRef: stored.row.orderRef });
      }
    }
    return Promise.resolve({ returns, unreadable });
  }

  /** Test seam: writes a stored row as-is (bypassing the aggregate), to model historical rows that cannot hydrate. */
  seedRawRow(tenantId: string, row: ReturnRequestRow, attempts: readonly AttemptRow[] = []): void {
    this.bucket(tenantId).set(row.id, { row: structuredClone(row), attempts });
  }

  private bucket(tenantId: string): Map<string, StoredReturn> {
    let bucket = this.store.get(tenantId);
    if (bucket === undefined) {
      bucket = new Map();
      this.store.set(tenantId, bucket);
    }
    return bucket;
  }

  /** Strictly increasing, so rows created in one process always order by creation even on one clock tick. */
  private stamp(): Date {
    this.lastCreatedAt = Math.max(this.lastCreatedAt + 1, this.now().getTime());
    return new Date(this.lastCreatedAt);
  }

  private findKey(tenantId: string, key: string): StoredReturn | undefined {
    for (const stored of this.store.get(tenantId)?.values() ?? []) {
      if (stored.row.submissionKey === key) return stored;
    }
    return undefined;
  }

  /** The tenant's rows whose trimmed, lowercased `orderRef` equals the lookup's, ascending `(createdAt, id)`. */
  private matching(orderRef: string, tenantId: string): StoredReturn[] {
    const key = orderRef.trim().toLowerCase();
    if (key === "") return [];
    return [...(this.store.get(tenantId)?.values() ?? [])]
      .filter((stored) => stored.row.orderRef.trim().toLowerCase() === key)
      .sort((a, b) => {
        const byTime = a.row.createdAt.getTime() - b.row.createdAt.getTime();
        if (byTime !== 0) return byTime;
        return a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0;
      });
  }

  private hydrate(stored: StoredReturn): ReturnRequest {
    // a fresh copy per read: the caller mutates the aggregate it gets, never the stored row
    return ReturnRequestMapper.toDomain(structuredClone(stored.row), [...stored.attempts]);
  }
}
