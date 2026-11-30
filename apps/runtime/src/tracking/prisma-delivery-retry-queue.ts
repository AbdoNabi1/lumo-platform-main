/**
 * Postgres adapter for the durable delivery-retry queue (Tracking P1-D2): `tracking.delivery_retries`.
 *
 * ## Supabase-pooler friendly
 *
 * Every statement is either a single autocommit query or one SHORT transaction. There is no `LISTEN`, no
 * session or advisory lock, no cursor and no long-held row lock: a claim is a lease written into the row
 * (`next_retry_at` pushed ahead, a fresh `lease_token`) inside a transaction that ends before any vendor is
 * called, so the transaction pooler may hand every statement a different backend connection.
 *
 * ## Claiming
 *
 * ```sql
 * UPDATE … SET next_retry_at = <lease>, lease_token = <token> WHERE id IN (
 *   SELECT id … WHERE tenant_id = $1 AND status = 'pending' AND next_retry_at <= $now
 *   ORDER BY next_retry_at LIMIT $n FOR UPDATE SKIP LOCKED
 * ) RETURNING …
 * ```
 *
 * `SKIP LOCKED` makes two sweepers that claim at the same instant take DISJOINT rows instead of waiting on
 * each other; the pushed `next_retry_at` keeps a row reserved after the transaction commits, so a sweeper
 * that is slow (or died) is only re-served once its lease runs out. Nothing here makes a sweeper wait.
 *
 * ## Fencing (B4)
 *
 * The lease is not enough on its own: a holder that outlives its lease would still settle "its" row. Every
 * settle / reschedule / release therefore adds `lease_token = <mine>` to its `WHERE`; once the row was claimed
 * again the token differs and the write changes nothing (returns `false`).
 *
 * ## Intent rows (B1)
 *
 * `appendWithIntents` writes the base event record and one pending row per routed destination in ONE
 * transaction, under the first send's lease token. A second append of the same record (the exact base
 * `(tenant_id, event_id)` constraint — nothing else) is not an error: it reads the stored record back and, from
 * the STORED destinations (not today's routing), gives every unfinished one that has no row yet its due row — or,
 * when it is disabled or removed, a terminal dead-lettered row with the reason — so a record from before this
 * existed is resumed too and nothing is acknowledged while a destination has neither a row nor a settlement.
 *
 * ## Tenancy
 *
 * The table is RLS-forced with a `tenant_isolation` policy and a read-only `due_scan_read` policy that is open
 * ONLY while the transaction-local `app.tracking_retry_scan` switch is on (and only for pending rows). The
 * cross-tenant part is the cheap read that finds which tenants have something due — it sets that switch for
 * that one query; every claim and every write then runs in that tenant's own scope (`app.tenant_id` set for
 * the transaction), so an ordinary tenant-scoped session never sees another tenant's rows, and the adapter
 * keeps working unchanged on the day the connection role stops bypassing RLS.
 *
 * Rows hold ids, counters, timestamps and a short sanitized error — no payload, no identity.
 */

import { randomUUID } from "node:crypto";

import type { IdGenerator } from "@platform/contracts";
import { runInTenantTransaction, type Database, type Prisma } from "@platform/db";
import {
  planStoredResume,
  type AppendWithIntentsOutcome,
  type ClaimedRetryEntry,
  type DeliveryRetryEntry,
  type DeliveryRetryKey,
  type DeliveryRetryQueuePort,
  type EventRecord,
  type StoredDestinationLookup,
} from "@platform/tracking";

import { eventRecordRow, foldRecord } from "./prisma-event-record-store";

/** Tenants looked at per `claimDue` call; the rest are served by the next sweep. */
const TENANT_SCAN_LIMIT = 50;

/**
 * Wall-clock ceiling on one `claimDue` call, and the transaction limits of each short transaction below: the
 * pass bound the sweeper's lock relies on (`delivery-retry-bounds.ts`) is only as good as these.
 */
export const CLAIM_BUDGET_MS = 20_000;
export const TX_OPTIONS = { maxWaitMs: 5_000, timeoutMs: 10_000 } as const;

interface ClaimedRow {
  readonly tenant_id: string;
  readonly event_id: string;
  readonly destination: string;
  readonly platform: string;
  readonly attempts: number;
  readonly event_timestamp: Date;
  readonly window_expires_at: Date;
  readonly next_retry_at: Date;
  readonly last_error: string | null;
  readonly lease_token: string;
}

/** Postgres `timestamp` columns are UTC wall-clock; an ISO string cast with `::timestamp` keeps it so. */
const iso = (date: Date): string => date.toISOString();

const BASE_CONSTRAINT = "tracking_event_records_tenant_id_event_id_key";

/**
 * True only for the unique violation of the base record's `(tenant_id, event_id)` key. Any other error — another
 * unique key, a timeout, a dropped connection — is a fault and must reach the consumer's retry, never be read as
 * "already recorded". Prisma names the violated key in `meta.target`: its column list, or the index name.
 */
export function isBaseRecordConflict(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const { code, meta } = cause as { code?: unknown; meta?: { target?: unknown } };
  if (code !== "P2002") return false;
  const target = meta?.target;
  const names = Array.isArray(target)
    ? target.map((item) => String(item))
    : typeof target === "string"
      ? [target]
      : [];
  if (names.includes(BASE_CONSTRAINT)) return true;
  const has = (...candidates: string[]): boolean =>
    candidates.every((candidate) => names.includes(candidate));
  return has("tenant_id", "event_id") || has("tenantId", "eventId");
}

export class PrismaDeliveryRetryQueue implements DeliveryRetryQueuePort {
  constructor(
    private readonly db: Database,
    private readonly idGenerator: IdGenerator,
    private readonly newLeaseToken: () => string = randomUUID,
  ) {}

  private intentRow(
    entry: DeliveryRetryEntry,
    at: Date,
    lease: { readonly token: string | null; readonly dueAt: Date },
  ) {
    return {
      id: this.idGenerator.generate(),
      tenantId: entry.tenantId,
      eventId: entry.eventId,
      destination: entry.destination,
      platform: entry.platform,
      status: "pending",
      attempts: entry.attempts,
      eventTimestamp: entry.eventTimestamp,
      windowExpiresAt: entry.windowExpiresAt,
      nextRetryAt: lease.dueAt,
      lastError: entry.lastError,
      leaseToken: lease.token,
      createdAt: at,
      updatedAt: at,
    };
  }

  async appendWithIntents(input: {
    readonly record: EventRecord;
    readonly intents: readonly DeliveryRetryEntry[];
    readonly leaseToken: string;
    readonly at: Date;
    readonly lookup: StoredDestinationLookup;
  }): Promise<AppendWithIntentsOutcome> {
    const { record, intents, leaseToken, at, lookup } = input;
    try {
      await runInTenantTransaction(
        this.db,
        record.tenantId,
        async (tx) => {
          await tx.trackingEventRecord.create({
            data: eventRecordRow(
              record,
              this.idGenerator.generate(),
            ) as unknown as Prisma.TrackingEventRecordUncheckedCreateInput,
          });
          if (intents.length > 0) {
            // ON CONFLICT DO NOTHING: a row of an earlier, half-finished attempt is never reset.
            await tx.trackingDeliveryRetry.createMany({
              skipDuplicates: true,
              data: intents.map((entry) =>
                this.intentRow(entry, at, { token: leaseToken, dueAt: entry.nextRetryAt }),
              ),
            });
          }
        },
        TX_OPTIONS,
      );
      return { kind: "appended" };
    } catch (cause) {
      // The transaction rolled back as a whole. Only the base record's own key means "this event was recorded
      // before"; anything else is a fault for the caller's retry.
      if (!isBaseRecordConflict(cause)) throw cause;
    }

    return runInTenantTransaction(
      this.db,
      record.tenantId,
      async (tx) => {
        const base = await tx.trackingEventRecord.findFirst({
          where: { tenantId: record.tenantId, eventId: record.eventId },
        });
        if (base === null) {
          // Deleted between the conflict and this read (retention): nothing to resume; let the retry append anew.
          throw new Error(
            `tracking: event record "${record.eventId}" vanished while resuming a duplicate append`,
          );
        }
        const revisions = await tx.trackingEventRevision.findMany({
          where: { tenantId: record.tenantId, eventId: record.eventId },
          orderBy: { revisionSeq: "asc" },
        });
        const stored = foldRecord(base, revisions);
        const existing = await tx.trackingDeliveryRetry.findMany({
          where: { tenantId: record.tenantId, eventId: record.eventId },
          select: { destination: true },
        });
        // Every destination the STORED record shows unfinished, whatever today's routing says.
        const plan = planStoredResume({
          record: stored,
          existing: existing.map((row) => row.destination),
          lookup,
          at,
        });
        let backfilled = 0;
        if (plan.create.length > 0) {
          // Due at once and held by nobody: the first attempt that should have owned these is gone.
          const created = await tx.trackingDeliveryRetry.createMany({
            skipDuplicates: true,
            data: plan.create.map((entry) => this.intentRow(entry, at, { token: null, dueAt: at })),
          });
          backfilled = created.count;
        }
        if (plan.unavailable.length > 0) {
          // Disabled or removed since: nothing can be sent, so the work ends HERE, durably, with its reason —
          // never left pending without a row.
          await tx.trackingDeliveryRetry.createMany({
            skipDuplicates: true,
            data: plan.unavailable.map(({ reason, ...entry }) => ({
              ...this.intentRow(entry, at, { token: null, dueAt: at }),
              status: "dead_lettered",
              deadLetterReason: reason,
              settledAt: at,
            })),
          });
        }
        return {
          kind: "duplicate",
          record: stored,
          backfilled,
          unavailable: plan.unavailable.map(({ destination, reason }) => ({ destination, reason })),
        } as const;
      },
      TX_OPTIONS,
    );
  }

  async claimDue(input: {
    readonly limit: number;
    readonly now: Date;
    readonly leaseMs: number;
  }): Promise<readonly ClaimedRetryEntry[]> {
    const nowIso = iso(input.now);
    const leaseIso = iso(new Date(input.now.getTime() + input.leaseMs));
    const startedAt = Date.now();

    // Cross-tenant, read-only, no locks: which tenants have something due, oldest first. ONE short transaction
    // behind the explicit `app.tracking_retry_scan` switch (migration 20261205000000: the `due_scan_read` policy is
    // open only while it is on, and only for pending rows). The switch is transaction-local, set for this query
    // and nothing else, and the query selects tenant ids only.
    const tenants = await this.db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.tracking_retry_scan', 'on', true)`;
        return tx.$queryRaw<{ tenant_id: string }[]>`
        SELECT tenant_id
        FROM "tracking"."delivery_retries"
        WHERE status = 'pending' AND next_retry_at <= ${nowIso}::timestamp
        GROUP BY tenant_id
        ORDER BY MIN(next_retry_at) ASC
        LIMIT ${TENANT_SCAN_LIMIT}`;
      },
      { maxWait: TX_OPTIONS.maxWaitMs, timeout: TX_OPTIONS.timeoutMs },
    );

    const claimed: ClaimedRetryEntry[] = [];
    for (const { tenant_id: tenantId } of tenants) {
      const remaining = input.limit - claimed.length;
      if (remaining <= 0) break;
      // A claim is bounded in wall-clock time (see CLAIM_BUDGET_MS): the tenants not reached are due next pass.
      if (Date.now() - startedAt >= CLAIM_BUDGET_MS) break;

      const leaseToken = this.newLeaseToken();
      const rows = await runInTenantTransaction(
        this.db,
        tenantId,
        (tx) =>
          tx.$queryRaw<ClaimedRow[]>`
          UPDATE "tracking"."delivery_retries" AS r
          SET next_retry_at = ${leaseIso}::timestamp, lease_token = ${leaseToken},
              updated_at = ${nowIso}::timestamp
          WHERE r.id IN (
            SELECT d.id
            FROM "tracking"."delivery_retries" AS d
            WHERE d.tenant_id = ${tenantId}
              AND d.status = 'pending'
              AND d.next_retry_at <= ${nowIso}::timestamp
            ORDER BY d.next_retry_at ASC
            LIMIT ${remaining}
            FOR UPDATE SKIP LOCKED
          )
          RETURNING r.tenant_id, r.event_id, r.destination, r.platform, r.attempts,
                    r.event_timestamp, r.window_expires_at, r.next_retry_at, r.last_error,
                    r.lease_token`,
        TX_OPTIONS,
      );
      for (const row of rows) {
        claimed.push({
          tenantId: row.tenant_id,
          eventId: row.event_id,
          destination: row.destination,
          platform: row.platform,
          attempts: row.attempts,
          eventTimestamp: row.event_timestamp,
          windowExpiresAt: row.window_expires_at,
          nextRetryAt: row.next_retry_at,
          lastError: row.last_error,
          leaseToken: row.lease_token,
        });
      }
    }
    return claimed;
  }

  async markDelivered(key: DeliveryRetryKey, leaseToken: string, at: Date): Promise<boolean> {
    return this.fenced(key, leaseToken, {
      status: "delivered",
      settledAt: at,
      updatedAt: at,
      leaseToken: null,
    });
  }

  async reschedule(
    key: DeliveryRetryKey,
    leaseToken: string,
    change: {
      readonly attempts: number;
      readonly nextRetryAt: Date;
      readonly lastError: string | null;
    },
    at: Date,
  ): Promise<boolean> {
    // The token is cleared: the row is nobody's again, due at `nextRetryAt`, and the old holder is fenced out.
    return this.fenced(key, leaseToken, {
      attempts: change.attempts,
      nextRetryAt: change.nextRetryAt,
      lastError: change.lastError,
      updatedAt: at,
      leaseToken: null,
    });
  }

  async markDeadLettered(
    key: DeliveryRetryKey,
    leaseToken: string,
    reason: string,
    at: Date,
  ): Promise<boolean> {
    return this.fenced(key, leaseToken, {
      status: "dead_lettered",
      deadLetterReason: reason,
      settledAt: at,
      updatedAt: at,
      leaseToken: null,
    });
  }

  async release(claims: readonly ClaimedRetryEntry[], at: Date): Promise<void> {
    const byTenant = new Map<string, ClaimedRetryEntry[]>();
    for (const claim of claims) {
      const list = byTenant.get(claim.tenantId) ?? [];
      list.push(claim);
      byTenant.set(claim.tenantId, list);
    }
    for (const [tenantId, list] of byTenant) {
      await runInTenantTransaction(
        this.db,
        tenantId,
        async (tx) => {
          for (const claim of list) {
            await tx.trackingDeliveryRetry.updateMany({
              where: {
                tenantId,
                eventId: claim.eventId,
                destination: claim.destination,
                status: "pending",
                leaseToken: claim.leaseToken,
              },
              data: { nextRetryAt: at, updatedAt: at, leaseToken: null },
            });
          }
        },
        TX_OPTIONS,
      );
    }
  }

  /** One fenced write: applies only to a row still pending AND still held under `leaseToken`. */
  private async fenced(
    key: DeliveryRetryKey,
    leaseToken: string,
    data: Prisma.TrackingDeliveryRetryUncheckedUpdateManyInput,
  ): Promise<boolean> {
    const result = await runInTenantTransaction(
      this.db,
      key.tenantId,
      (tx) =>
        tx.trackingDeliveryRetry.updateMany({
          where: {
            tenantId: key.tenantId,
            eventId: key.eventId,
            destination: key.destination,
            status: "pending",
            leaseToken,
          },
          data,
        }),
      TX_OPTIONS,
    );
    return result.count > 0;
  }
}
