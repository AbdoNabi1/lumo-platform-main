import {
  SHIPMENT_COMMIT_RECONCILE_GROUP,
  type DispatchCommitOutcome,
  type OrderStockCleanup,
} from "@platform/admin";
import { PrismaProcessedEventStore, runInTenantTransaction } from "@platform/db";
import type { ProcessedEventStore } from "@platform/messaging";
import { AsyncLocalStorage } from "node:async_hooks";
import type { RuntimeCore } from "../composition";
import { readTenantDirectoryPage, TENANT_DIRECTORY_PAGE_SIZE } from "./tenant-directory-reader";

/**
 * The reconcile marker's inbox group. DISTINCT from the live consumer's `inventory.shipment-commit`, so a live marker
 * never hides a reconcile candidate: a fulfilment the live consumer already settled has a ledger row (or, when the
 * dispatch had zero effect, only the live marker) and the reconciler re-attempts it ONCE and writes its own marker.
 * Defined in `@platform/admin` (next to the returns settlement read that probes the same key) and re-exported here, so
 * every existing import keeps working and the two can never drift apart.
 */
export { SHIPMENT_COMMIT_RECONCILE_GROUP };

/** Fulfilment attempts per tick, over every tenant. Backlog age is an alert metric, not a completion promise. */
export const RECONCILE_MAX_ATTEMPTS_PER_TICK = 200;
/** Candidates read (and attempted) per tenant visit; visits go round-robin across the page's tenants. */
export const RECONCILE_SLICE_PER_VISIT = 10;
/** Tenants per tick: one directory page. */
export const RECONCILE_MAX_TENANTS_PER_TICK = TENANT_DIRECTORY_PAGE_SIZE;

/** A failed attempt warns at most this often per fulfilment (the counters still count every occurrence). */
const FAILURE_LOG_INTERVAL_MS = 60 * 60_000;
/** One attempt holds the order lock across a commit: the same envelope as the live consumers. */
const ATTEMPT_TRANSACTION_OPTIONS = { timeoutMs: 30_000, maxWaitMs: 10_000 } as const;

/** What one tick did. Counts only: no ids, no customer data. */
export interface ShipmentReconcileReport {
  /** Tenants whose candidates were read this tick. */
  readonly tenantsVisited: number;
  /** Candidate fulfilments returned by those reads. */
  readonly scanned: number;
  /** Transactions begun, one per fulfilment: `attempted = committed + zeroEffect + noop + failed`. */
  readonly attempted: number;
  /** Attempts that wrote at least one ledger row. */
  readonly committed: number;
  /** Acknowledged with no ledger row (marker written): skipped outcomes, `not_reserved`, `ambiguous_variant`, … */
  readonly zeroEffect: number;
  /** Lost a race — a concurrent worker marked it first, or every line was already committed. Nothing to do. */
  readonly noop: number;
  /** Rolled back (no marker), retried on a later traversal. */
  readonly failed: number;
  /** Attempts with at least one such line (an overlapping annotation, not a partition of `attempted`). */
  readonly notReserved: number;
  readonly ambiguousVariant: number;
  readonly shortfall: number;
  /** Tenants whose candidate read failed this tick. */
  readonly tenantErrors: number;
  /** Tenants of this tick's list that were not read to the end (budget spent or stopped): a lower bound on remaining work. */
  readonly deferred: number;
  /** Shutdown arrived mid-tick: the current attempt finished and nothing further started. */
  readonly stopped: boolean;
  readonly durationMs: number;
}

export interface ShipmentCommitReconciler {
  tick(options?: { readonly shouldStop?: () => boolean }): Promise<ShipmentReconcileReport>;
}

type ReconcilerCore = Pick<RuntimeCore, "prisma" | "platformTenantId" | "logger" | "clock"> & {
  readonly config: Pick<RuntimeCore["config"], "TENANT_MODE">;
};

export interface ShipmentCommitReconcilerDeps {
  /** The ONE coordinator the live consumers and the synchronous cancel adapter use. Only `commitDispatchedById` is called. */
  readonly cleanup: Pick<OrderStockCleanup, "commitDispatchedById">;
  /**
   * The throttle whose `logger` the coordinator in `cleanup` was built with: each attempt runs inside its tenant scope
   * so the coordinator's anomaly warnings are rate-limited per (tenant, fulfilment, reason). Omitted = no throttling.
   */
  readonly anomalyLog?: AnomalyLogThrottle;
  readonly now?: () => Date;
  /** Defaults to the Postgres inbox under {@link SHIPMENT_COMMIT_RECONCILE_GROUP}. */
  readonly markers?: ProcessedEventStore;
  /** Defaults to the real `tenancy.tenants` reader under the platform scope. */
  readonly readDirectory?: (
    after: string | undefined,
    first: number,
  ) => Promise<{ readonly ids: readonly string[]; readonly next: string | null }>;
}

interface CandidateRow {
  readonly id: string;
  readonly dispatched_at: Date;
}

interface Cursor {
  /** ISO instant of the last row passed. */
  readonly at: string;
  readonly id: string;
}

/** A repeat anomaly warning for one (tenant, fulfilment, reason) is emitted at most this often. */
const ANOMALY_LOG_INTERVAL_MS = 60 * 60_000;
/** Throttle map size above which expired keys are dropped (a long-lived worker must not grow it without bound). */
const ANOMALY_LOG_PRUNE_AT = 5_000;

type CoreLogger = ReconcilerCore["logger"];

/**
 * The reconciler coordinator's logger. The coordinator (`OrderStockCleanup`) stays the ONE logging owner of the
 * per-line anomalies (`ambiguous_variant`, `shortfall`, a closed order's `not_reserved`); this wraps ONLY that
 * coordinator instance's logger so a candidate that keeps coming back (marker failure → rollback → retry, a lost marker
 * race) warns once per hour per `(tenant, fulfilment, reason)` instead of once per traversal. It filters log lines and
 * nothing else: outcomes, the attempt, and every report counter are untouched, and the other levels pass straight
 * through. The tenant comes from the attempt in progress ({@link AnomalyLogThrottle.forTenant}); the fulfilment and the
 * reason (the message name) from the warning itself. A warning that names no fulfilment is never held back.
 */
export interface AnomalyLogThrottle {
  readonly logger: CoreLogger;
  /** Runs one attempt with `tenantId` as the scope of every anomaly warning it emits. */
  forTenant<T>(tenantId: string, run: () => Promise<T>): Promise<T>;
}

export function createAnomalyLogThrottle(
  base: CoreLogger,
  nowMs: () => number,
  intervalMs: number = ANOMALY_LOG_INTERVAL_MS,
): AnomalyLogThrottle {
  const scope = new AsyncLocalStorage<string>();
  const lastLoggedAt = new Map<string, number>();

  const wrap = (inner: CoreLogger): CoreLogger => ({
    debug: (message, fields) => inner.debug(message, fields),
    info: (message, fields) => inner.info(message, fields),
    error: (message, fields) => inner.error(message, fields),
    child: (name) => wrap(inner.child(name)),
    warn: (message, fields) => {
      const fulfilment = fields?.fulfillmentOrderId;
      if (typeof fulfilment !== "string") {
        inner.warn(message, fields);
        return;
      }
      const key = `${scope.getStore() ?? "unscoped"}:${fulfilment}:${message}`;
      const at = nowMs();
      const last = lastLoggedAt.get(key);
      if (last !== undefined && at - last < intervalMs) return;
      if (lastLoggedAt.size >= ANOMALY_LOG_PRUNE_AT) {
        for (const [existing, loggedAt] of lastLoggedAt) {
          if (at - loggedAt >= intervalMs) lastLoggedAt.delete(existing);
        }
      }
      lastLoggedAt.set(key, at);
      inner.warn(message, fields);
    },
  });

  return {
    logger: wrap(base),
    forTenant: (tenantId, run) => scope.run(tenantId, run),
  };
}

/** The marker insert lost to a concurrent reconciler: roll this attempt back, count a noop. */
class ReconcileRaced extends Error {
  constructor() {
    super("reconcile marker already written by a concurrent attempt");
    this.name = "ReconcileRaced";
  }
}

type Attempt =
  | { readonly kind: "noop" }
  | {
      readonly kind: "completed";
      readonly committed: boolean;
      readonly noop: boolean;
      readonly notReserved: boolean;
      readonly ambiguousVariant: boolean;
      readonly shortfall: boolean;
    };

function classify(outcome: DispatchCommitOutcome): Attempt {
  if ("skipped" in outcome) {
    return {
      kind: "completed",
      committed: false,
      noop: false,
      notReserved: false,
      ambiguousVariant: false,
      shortfall: false,
    };
  }
  const { outcomes, rows } = outcome.result;
  const has = (reason: string): boolean => outcomes.some((line) => line.reason === reason);
  const allReplays = outcomes.length > 0 && outcomes.every((l) => l.reason === "already_committed");
  return {
    kind: "completed",
    committed: rows.length > 0,
    noop: rows.length === 0 && allReplays,
    notReserved: has("not_reserved"),
    ambiguousVariant: has("ambiguous_variant"),
    shortfall: has("shortfall"),
  };
}

/**
 * Wave 3b-1b-1 `ReconcileShipmentCommits` — re-attempts dispatched fulfilments whose stock was never settled (a dispatch
 * event an old relay discarded, a dead-lettered delivery). It repairs a lost event ONLY while the order's reservation
 * still exists: it cannot restore one an old cancellation path already released, and it makes neither API-first nor
 * old-cancellation overlap safe (see the rollout runbook).
 *
 * Candidate = `dispatched_at IS NOT NULL` AND no `order_shipment` ledger row AND no reconcile marker. NO lookback and NO
 * settle delay: an old unprocessed dispatch stays visible however old it is, and a fulfilment dispatched seconds ago is
 * simply attempted under the order lock like any other (the live consumer and the reconciler then serialise and the ledger
 * makes the second a no-op). Keyset `(dispatched_at, id)`, one tenant-scoped transaction per fulfilment attempt, the
 * reconcile marker written in that same transaction — any COMPLETED attempt (committed, not_reserved, zero effect, …)
 * leaves the candidate set through its marker, never through a fake ledger row; a failure rolls back that attempt only.
 *
 * Bounds per tick: 200 attempts in total, at most 50 tenant scopes IN TOTAL (one directory page, with the platform scope
 * counted inside the 50), 10 candidates per tenant visit, round-robin across the tenants, strictly sequential. A scope
 * the tick could not reach (budget spent, shutdown, a full list) is carried and served first on the next tick. The
 * continuation state (per-tenant keyset cursors, directory cursor) is in memory: a restart begins again from the oldest
 * candidate, which is harmless because every attempt is idempotent.
 *
 * Tenant discovery: `single` mode = the configured tenant (`core.platformTenantId`); `multi` = the `tenancy.tenants`
 * directory paged under the platform scope, plus the platform tenant once per directory cycle. No `core.distributedLock`:
 * correctness is the order lock, the ledger claim and the marker, not a timer lease.
 */
export function buildShipmentCommitReconciler(
  core: ReconcilerCore,
  deps: ShipmentCommitReconcilerDeps,
): ShipmentCommitReconciler {
  const markers: ProcessedEventStore =
    deps.markers ?? new PrismaProcessedEventStore(core.prisma, SHIPMENT_COMMIT_RECONCILE_GROUP);
  const readDirectory =
    deps.readDirectory ?? ((after, first) => readTenantDirectoryPage(core, after, first));
  const now = deps.now ?? ((): Date => core.clock.now());

  const cursors = new Map<string, Cursor>();
  /** Tick number at which each tenant was last visited; the least recently served go first. */
  const served = new Map<string, number>();
  const lastFailureLogAt = new Map<string, number>();
  let directoryCursor: string | null = null;
  let tickNumber = 0;
  /** True at the start of every directory cycle: the platform scope is owed one visit in it. */
  let cycleStart = true;
  /**
   * Tenant scopes owed a visit that a tick could not reach (attempt budget spent, shutdown, or a full list): served
   * FIRST on the next tick, so no directory id and no platform visit is ever dropped by advancing past it.
   */
  let carried: string[] = [];

  interface TickPlan {
    /** At most {@link RECONCILE_MAX_TENANTS_PER_TICK} scopes, the platform scope included. */
    readonly tenantIds: string[];
    /** Owed scopes that did not fit under the cap this tick (only possible when the carry itself is full). */
    readonly overflow: string[];
    readonly commit: () => void;
  }

  /**
   * ONE list per tick, hard-capped at 50 tenant scopes IN TOTAL (the platform scope is inside the budget, not beside
   * it): the carried obligations first, then one directory page sized to the room left — with a slot reserved for the
   * platform scope at the start of a cycle, since the directory is not guaranteed to list it. Nothing is truncated: what
   * does not fit is carried. State changes only when the tick's plan is committed, so a failed directory read does not
   * advance the cursor or lose an obligation.
   */
  const planTick = async (): Promise<TickPlan> => {
    if (core.config.TENANT_MODE === "single") {
      return { tenantIds: [core.platformTenantId], overflow: [], commit: () => undefined };
    }
    const queue = [...carried];
    const platformOwed = cycleStart && !queue.includes(core.platformTenantId);
    const room = RECONCILE_MAX_TENANTS_PER_TICK - queue.length - (platformOwed ? 1 : 0);
    let nextCursor = directoryCursor;
    let wrapped = false;
    if (room > 0) {
      const page = await readDirectory(directoryCursor ?? undefined, room);
      for (const id of page.ids) if (!queue.includes(id)) queue.push(id);
      nextCursor = page.next;
      wrapped = page.next === null;
    }
    // The platform's own shop is not guaranteed a directory row: one visit per cycle, deduplicated, in the reserved slot.
    if (platformOwed && !queue.includes(core.platformTenantId)) queue.push(core.platformTenantId);
    const tenantIds = queue.slice(0, RECONCILE_MAX_TENANTS_PER_TICK);
    return {
      tenantIds,
      overflow: queue.slice(RECONCILE_MAX_TENANTS_PER_TICK),
      commit: () => {
        // The platform obligation was handed to this tick's list (or to the carry, via the overflow) either way.
        cycleStart = room > 0 ? wrapped : false;
        directoryCursor = nextCursor;
      },
    };
  };

  const readCandidates = (
    tenantId: string,
    cursor: Cursor | undefined,
    slice: number,
  ): Promise<CandidateRow[]> => {
    const cursorAt = cursor?.at ?? null;
    const cursorId = cursor?.id ?? null;
    return runInTenantTransaction(
      core.prisma,
      tenantId,
      (tx) =>
        tx.$queryRaw<CandidateRow[]>`
        SELECT fo.id, fo.dispatched_at FROM "fulfillment"."fulfillment_orders" fo
        WHERE fo.tenant_id = ${tenantId} AND fo.dispatched_at IS NOT NULL
          AND (${cursorAt}::timestamp IS NULL
               OR (fo.dispatched_at, fo.id) > (${cursorAt}::timestamp, ${cursorId}::uuid))
          AND NOT EXISTS (SELECT 1 FROM "inventory"."inventory_adjustments" a
                           WHERE a.tenant_id = fo.tenant_id AND a.kind = 'order_shipment'
                             AND a.fulfillment_order_id = fo.id)
          AND NOT EXISTS (SELECT 1 FROM "platform"."inbox_processed_events" p
                           WHERE p.consumer_group = 'inventory.shipment-commit.reconcile'
                             AND p.message_id = fo.id)
        ORDER BY fo.dispatched_at ASC, fo.id ASC LIMIT ${slice}`,
    );
  };

  /** ONE transaction: coordinator, then the marker. Anything thrown rolls both back. */
  const attempt = async (tenantId: string, fulfillmentOrderId: string): Promise<Attempt> => {
    try {
      const run = (): Promise<Attempt> =>
        runInTenantTransaction(
          core.prisma,
          tenantId,
          async (tx) => {
            // No `expectedOrderRef`: that is the live consumer's payload check; the persisted fulfilment is the truth here.
            const outcome = await deps.cleanup.commitDispatchedById(
              tenantId,
              fulfillmentOrderId,
              tx,
            );
            const fresh = await markers.recordIfNew(fulfillmentOrderId, now().toISOString(), tx);
            if (!fresh) throw new ReconcileRaced();
            return classify(outcome);
          },
          ATTEMPT_TRANSACTION_OPTIONS,
        );
      return await (deps.anomalyLog === undefined
        ? run()
        : deps.anomalyLog.forTenant(tenantId, run));
    } catch (error) {
      if (error instanceof ReconcileRaced) return { kind: "noop" };
      throw error;
    }
  };

  const warnAttemptFailed = (
    tenantId: string,
    fulfillmentOrderId: string,
    error: unknown,
  ): void => {
    const key = `${tenantId}:${fulfillmentOrderId}:failed`;
    const at = now().getTime();
    const last = lastFailureLogAt.get(key);
    if (last !== undefined && at - last < FAILURE_LOG_INTERVAL_MS) return;
    lastFailureLogAt.set(key, at);
    // Ids and the error CLASS only — a message could carry data.
    core.logger.warn("inventory.shipment_commit.reconcile_attempt_failed", {
      tenantId,
      fulfillmentOrderId,
      error: error instanceof Error ? error.name : "unknown",
    });
  };

  return {
    async tick(options = {}): Promise<ShipmentReconcileReport> {
      const shouldStop = options.shouldStop ?? ((): boolean => false);
      const startedAt = now().getTime();
      tickNumber += 1;

      const plan = await planTick();
      const tenantIds = plan.tenantIds;
      plan.commit();
      const order = tenantIds
        .map((tenantId, index) => ({ tenantId, index, last: served.get(tenantId) ?? 0 }))
        .sort((a, b) => a.last - b.last || a.index - b.index)
        .map((entry) => entry.tenantId);

      const totals = {
        scanned: 0,
        attempted: 0,
        committed: 0,
        zeroEffect: 0,
        noop: 0,
        failed: 0,
        notReserved: 0,
        ambiguousVariant: 0,
        shortfall: 0,
        tenantErrors: 0,
      };
      const visited = new Set<string>();
      const finished = new Set<string>(); // read to the end, or errored: no more work for them this tick
      let attemptsLeft = RECONCILE_MAX_ATTEMPTS_PER_TICK;
      let stopped = false;

      const visit = async (tenantId: string): Promise<void> => {
        const slice = Math.min(RECONCILE_SLICE_PER_VISIT, attemptsLeft);
        visited.add(tenantId);
        served.set(tenantId, tickNumber);
        let rows: CandidateRow[];
        try {
          rows = await readCandidates(tenantId, cursors.get(tenantId), slice);
        } catch (error) {
          totals.tenantErrors += 1;
          finished.add(tenantId);
          core.logger.error("inventory.shipment_commit.reconcile_tenant_failed", {
            tenantId,
            error: error instanceof Error ? error.name : "unknown",
          });
          return;
        }
        totals.scanned += rows.length;
        for (const row of rows) {
          if (shouldStop()) {
            stopped = true;
            return;
          }
          totals.attempted += 1;
          attemptsLeft -= 1;
          try {
            const result = await attempt(tenantId, row.id);
            if (result.kind === "noop" || result.noop) totals.noop += 1;
            else if (result.committed) totals.committed += 1;
            else totals.zeroEffect += 1;
            if (result.kind === "completed") {
              if (result.notReserved) totals.notReserved += 1;
              if (result.ambiguousVariant) totals.ambiguousVariant += 1;
              if (result.shortfall) totals.shortfall += 1;
            }
          } catch (error) {
            totals.failed += 1;
            warnAttemptFailed(tenantId, row.id, error);
          }
          // Past this row whatever happened to it: a failure is revisited on the next traversal, not on the next slice.
          cursors.set(tenantId, { at: row.dispatched_at.toISOString(), id: row.id });
        }
        if (rows.length < slice) {
          // A short page: the eligible range was traversed. Wrap, so failures left behind are retried next time.
          cursors.delete(tenantId);
          finished.add(tenantId);
        }
      };

      try {
        outer: while (attemptsLeft > 0 && !stopped && !shouldStop()) {
          let progressed = false;
          for (const tenantId of order) {
            if (finished.has(tenantId)) continue;
            if (attemptsLeft <= 0) break;
            if (shouldStop()) {
              stopped = true;
              break outer;
            }
            progressed = true;
            await visit(tenantId);
            if (stopped) break outer;
          }
          if (!progressed) break;
        }
      } finally {
        // Owed but not reached (budget spent / shutdown): served first next tick, never dropped. Visited tenants are not
        // carried — their continuation is their own keyset cursor, picked up when the directory lists them again.
        carried = [...plan.overflow, ...tenantIds.filter((tenantId) => !visited.has(tenantId))];
      }
      if (!stopped && shouldStop()) stopped = true;

      const report: ShipmentReconcileReport = {
        tenantsVisited: visited.size,
        ...totals,
        deferred:
          tenantIds.filter((tenantId) => !finished.has(tenantId)).length + plan.overflow.length,
        stopped,
        durationMs: Math.max(0, now().getTime() - startedAt),
      };
      // Counts only — and logged for an empty tick too, so a sweep that found nothing is visibly a sweep that ran.
      core.logger.info("inventory.shipment_commit.reconcile", { ...report });
      return report;
    },
  };
}
