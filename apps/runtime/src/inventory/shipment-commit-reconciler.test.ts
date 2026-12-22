import {
  OrderStockCleanup,
  SHIPMENT_COMMIT_RECONCILE_GROUP as ADMIN_RECONCILE_GROUP,
  type DispatchCommitOutcome,
} from "@platform/admin";
import type { CommitFulfillmentStockResult, CommitLineOutcome } from "@platform/inventory";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeCore } from "../composition";
import {
  buildShipmentCommitReconciler,
  createAnomalyLogThrottle,
  RECONCILE_MAX_ATTEMPTS_PER_TICK,
  RECONCILE_SLICE_PER_VISIT,
  SHIPMENT_COMMIT_RECONCILE_GROUP,
  type ShipmentCommitReconciler,
} from "./shipment-commit-reconciler";

const PLATFORM = "platform-shop";
const T0 = Date.parse("2026-12-13T10:00:00.000Z");

beforeEach(() => {
  expect.hasAssertions();
});

// ---------------------------------------------------------------------------------------------------------------
// A tiny in-memory world: fulfilments, ledger, reconcile markers, an RLS-like transaction.
// ---------------------------------------------------------------------------------------------------------------

interface Fulfilment {
  readonly id: string;
  readonly tenantId: string;
  readonly dispatchedAt: Date;
  ledgered: boolean;
}

type Behaviour = "commit" | "zero" | "fail" | "not_reserved" | "ambiguous" | "shortfall" | "dupe";

interface FakeTx {
  scope: string | undefined;
  readonly pendingMarkers: string[];
  readonly pendingLedger: string[];
  readonly $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<number>;
  readonly $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown[]>;
}

interface CandidateQuery {
  readonly sql: string;
  readonly values: readonly unknown[];
  readonly scope: string | undefined;
}

function buildWorld() {
  const fulfilments: Fulfilment[] = [];
  const markers = new Set<string>();
  const markerTimes: string[] = [];
  const behaviours = new Map<string, Behaviour>();
  const queries: CandidateQuery[] = [];
  const transactions: { scope: string | undefined; options: unknown }[] = [];
  const attempts: { tenantId: string; id: string; scope: string | undefined; extra: unknown }[] =
    [];
  const failQueryFor = new Set<string>();
  const clock = { at: T0 };

  const line = (reason: CommitLineOutcome["reason"], committed = 0): CommitLineOutcome => ({
    lineRef: "line:0:x",
    productId: "p-1",
    variantId: null,
    requested: 2,
    committed,
    uncommitted: 2 - committed,
    reason,
    itemId: committed > 0 ? "item-1" : null,
  });
  const resultOf = (
    id: string,
    outcomes: CommitLineOutcome[],
    rows: number,
  ): CommitFulfillmentStockResult => ({
    fulfillmentOrderId: id,
    orderRef: "order-1",
    outcomes,
    rows: Array.from({ length: rows }, () => ({
      itemId: "item-1",
      warehouseId: "w-1",
      delta: -1,
      onHandAfter: 0,
      reservedAfter: 0,
    })),
  });

  const candidates = (tx: FakeTx, values: readonly unknown[]): unknown[] => {
    const [tenantId, cursorAtA, , cursorId, slice] = values as [
      string,
      string | null,
      string | null,
      string | null,
      number,
    ];
    if (failQueryFor.has(tenantId)) throw new Error("candidate query failed");
    return (
      fulfilments
        // an RLS-enforcing role: only the transaction's own tenant is visible, whatever the predicate says
        .filter((f) => f.tenantId === tx.scope && f.tenantId === tenantId)
        .filter((f) => !f.ledgered && !markers.has(f.id))
        .filter((f) => {
          if (cursorAtA === null) return true;
          const at = Date.parse(`${cursorAtA}`);
          const time = f.dispatchedAt.getTime();
          return time > at || (time === at && f.id > (cursorId ?? ""));
        })
        .sort(
          (a, b) => a.dispatchedAt.getTime() - b.dispatchedAt.getTime() || (a.id < b.id ? -1 : 1),
        )
        .slice(0, slice)
        .map((f) => ({ id: f.id, dispatched_at: f.dispatchedAt }))
    );
  };

  const prisma = {
    $transaction: vi.fn(async (fn: (tx: FakeTx) => Promise<unknown>, options?: unknown) => {
      const tx: FakeTx = {
        scope: undefined,
        pendingMarkers: [],
        pendingLedger: [],
        $executeRaw: async (_strings, ...values) => {
          tx.scope = values[0] as string;
          return 1;
        },
        $queryRaw: async (strings, ...values) => {
          queries.push({ sql: strings.join("?"), values, scope: tx.scope });
          return candidates(tx, values);
        },
      };
      transactions.push({ scope: undefined, options });
      const record = transactions[transactions.length - 1];
      const out = await fn(tx);
      // committed: only now do the writes become visible (a thrown error above rolled all of them back)
      if (record) record.scope = tx.scope;
      for (const id of tx.pendingMarkers) markers.add(id);
      for (const id of tx.pendingLedger) {
        const row = fulfilments.find((f) => f.id === id);
        if (row) row.ledgered = true;
      }
      return out;
    }),
  };

  const cleanup = {
    commitDispatchedById: vi.fn(
      async (
        tenantId: string,
        id: string,
        tx: unknown,
        extra?: unknown,
      ): Promise<DispatchCommitOutcome> => {
        const t = tx as FakeTx;
        attempts.push({ tenantId, id, scope: t.scope, extra });
        const behaviour = behaviours.get(id) ?? "commit";
        if (behaviour === "fail") throw new Error(`stock commit failed for ${id}`);
        if (behaviour === "zero") return { skipped: "order_not_found" };
        if (behaviour === "not_reserved") {
          return { result: resultOf(id, [line("not_reserved")], 0) };
        }
        if (behaviour === "ambiguous") {
          return { result: resultOf(id, [line("ambiguous_variant")], 0) };
        }
        if (behaviour === "shortfall") {
          t.pendingLedger.push(id);
          return { result: resultOf(id, [line("shortfall", 1)], 1) };
        }
        if (behaviour === "dupe") {
          return { result: resultOf(id, [line("already_committed")], 0) };
        }
        t.pendingLedger.push(id);
        return { result: resultOf(id, [line("committed", 2)], 1) };
      },
    ),
  };

  const markerStore = {
    has: vi.fn(async (id: string) => markers.has(id)),
    recordIfNew: vi.fn(async (id: string, processedAt: string, tx?: unknown) => {
      const t = tx as FakeTx;
      if (markers.has(id) || t.pendingMarkers.includes(id)) return false;
      t.pendingMarkers.push(id);
      markerTimes.push(processedAt);
      return true;
    }),
  };

  const seed = (
    tenantId: string,
    count: number,
    options: { from?: number; ageMs?: number; sameInstant?: boolean } = {},
  ): string[] => {
    const ids: string[] = [];
    const from = options.from ?? 0;
    for (let i = from; i < from + count; i += 1) {
      const id = `${tenantId}-f${String(i).padStart(4, "0")}`;
      const base = T0 - (options.ageMs ?? 86_400_000 * 30);
      fulfilments.push({
        id,
        tenantId,
        dispatchedAt: new Date(options.sameInstant ? base : base + i * 1_000),
        ledgered: false,
      });
      ids.push(id);
    }
    return ids;
  };

  return {
    fulfilments,
    markers,
    markerTimes,
    behaviours,
    queries,
    transactions,
    attempts,
    failQueryFor,
    clock,
    prisma,
    cleanup,
    markerStore,
    seed,
    resultOf,
    line,
  };
}

type World = ReturnType<typeof buildWorld>;

function buildLogger() {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: () => logger,
  };
  return logger;
}

/** The directory as the real reader pages it: ascending ids, `first` per page, the last id as continuation. */
function directory(ids: readonly string[]) {
  const sorted = [...ids].sort();
  return vi.fn(async (after: string | undefined, first: number) => {
    const rest = sorted.filter((id) => after === undefined || id > after);
    const page = rest.slice(0, first);
    return { ids: page, next: rest.length > first ? (page.at(-1) ?? null) : null };
  });
}

function setup(
  options: {
    mode?: "single" | "multi";
    directoryIds?: readonly string[];
    world?: World;
  } = {},
) {
  const world = options.world ?? buildWorld();
  const logger = buildLogger();
  const readDirectory = directory(options.directoryIds ?? []);
  const core = {
    prisma: world.prisma,
    platformTenantId: PLATFORM,
    logger,
    clock: { now: () => new Date(world.clock.at) },
    config: { TENANT_MODE: options.mode ?? "single" },
  } as unknown as RuntimeCore;
  const reconciler: ShipmentCommitReconciler = buildShipmentCommitReconciler(core, {
    cleanup: world.cleanup,
    markers: world.markerStore,
    readDirectory,
  });
  return { world, logger, readDirectory, core, reconciler };
}

const visitedTenants = (world: World): string[] => [
  ...new Set(world.queries.map((q) => String(q.values[0]))),
];

// ---------------------------------------------------------------------------------------------------------------

describe("constants", () => {
  it("pins the bounds and the marker group", () => {
    expect(RECONCILE_MAX_ATTEMPTS_PER_TICK).toBe(200);
    expect(RECONCILE_SLICE_PER_VISIT).toBe(10);
    // distinct from the live consumer's group, so a live marker never hides a reconcile candidate
    expect(SHIPMENT_COMMIT_RECONCILE_GROUP).toBe("inventory.shipment-commit.reconcile");
  });

  it("is the admin-owned constant itself: the returns settlement reader and the reconciler can never drift apart (A2 5.5 / L-A3)", () => {
    expect(ADMIN_RECONCILE_GROUP).toBe("inventory.shipment-commit.reconcile");
    expect(SHIPMENT_COMMIT_RECONCILE_GROUP).toBe(ADMIN_RECONCILE_GROUP);
    // one definition only: the reconciler imports the admin constant and re-exports it, it never declares a second one
    const source = readFileSync(
      new URL("./shipment-commit-reconciler.ts", import.meta.url),
      "utf8",
    );
    expect(source).not.toMatch(/\b(const|let|var)\s+SHIPMENT_COMMIT_RECONCILE_GROUP\b/);
    expect(source).toMatch(
      /import\s*\{[^}]*\bSHIPMENT_COMMIT_RECONCILE_GROUP\b[^}]*\}\s*from "@platform\/admin"/,
    );
    expect(source).toMatch(/export\s*\{\s*SHIPMENT_COMMIT_RECONCILE_GROUP\s*\}/);
  });
});

describe("one attempt = one tenant-scoped transaction", () => {
  it("scopes each attempt to the MERCHANT tenant, passes that tx to the coordinator without an expected order ref", async () => {
    const { world, reconciler } = setup({ mode: "multi", directoryIds: ["shop-a"] });
    const [id] = world.seed("shop-a", 1);

    await reconciler.tick();

    expect(world.cleanup.commitDispatchedById).toHaveBeenCalledTimes(1);
    expect(world.attempts).toEqual([{ tenantId: "shop-a", id, scope: "shop-a", extra: undefined }]);
    expect(world.attempts[0]?.scope).not.toBe(PLATFORM);
  });

  it("opens one transaction per fulfilment (plus one read per visit) with the 30 s / 10 s options", async () => {
    const { world, reconciler } = setup();
    world.seed(PLATFORM, 3);

    await reconciler.tick();

    // 1 candidate read (3 < 10 ⇒ exhausted, one visit) + 3 attempts
    expect(world.prisma.$transaction).toHaveBeenCalledTimes(1 + 3);
    const optioned = world.transactions.filter(
      (t) => (t.options as { timeout?: number } | undefined)?.timeout === 30_000,
    );
    expect(optioned).toHaveLength(3);
    for (const t of optioned) expect(t.options).toEqual({ maxWait: 10_000, timeout: 30_000 });
  });

  it("writes the reconcile marker in the SAME transaction: group, fulfilment id, ISO string", async () => {
    const { world, reconciler } = setup();
    const [id] = world.seed(PLATFORM, 1);

    await reconciler.tick();

    expect(world.markerStore.recordIfNew).toHaveBeenCalledWith(
      id,
      new Date(T0).toISOString(),
      expect.objectContaining({ pendingMarkers: [id] }),
    );
    expect(world.markers.has(id ?? "")).toBe(true);
  });

  it("the default marker store is the Postgres inbox under the reconcile group, keyed by the fulfilment id", async () => {
    const world = buildWorld();
    const created: unknown[] = [];
    const logger = buildLogger();
    const core = {
      prisma: {
        $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
          fn({
            $executeRaw: async () => 1,
            $queryRaw: async () => [
              { id: "11111111-1111-4111-8111-111111111111", dispatched_at: new Date(T0) },
            ],
            processedEvent: {
              create: async (args: unknown) => {
                created.push(args);
                return {};
              },
            },
          }),
      },
      platformTenantId: PLATFORM,
      logger,
      clock: { now: () => new Date(T0) },
      config: { TENANT_MODE: "single" },
    } as unknown as RuntimeCore;
    const reconciler = buildShipmentCommitReconciler(core, {
      cleanup: { commitDispatchedById: async () => ({ skipped: "order_not_found" }) },
    });

    await reconciler.tick();

    expect(created).toEqual([
      {
        data: {
          consumerGroup: "inventory.shipment-commit.reconcile",
          messageId: "11111111-1111-4111-8111-111111111111",
          processedAt: new Date(T0),
        },
      },
    ]);
    world.clock.at = T0;
  });

  it("a completed zero-effect attempt (skipped) still leaves the candidate set through its marker, never a ledger row", async () => {
    const { world, reconciler } = setup();
    const [id] = world.seed(PLATFORM, 1);
    world.behaviours.set(id ?? "", "zero");

    const first = await reconciler.tick();
    const second = await reconciler.tick();

    expect(first).toMatchObject({ attempted: 1, zeroEffect: 1, committed: 0, failed: 0 });
    expect(world.markers.has(id ?? "")).toBe(true);
    expect(world.fulfilments[0]?.ledgered).toBe(false);
    expect(second).toMatchObject({ scanned: 0, attempted: 0 });
  });

  it("a failure rolls the attempt back (no marker, no ledger), is counted and the loop continues", async () => {
    const { world, reconciler } = setup();
    const [bad, good] = world.seed(PLATFORM, 2);
    world.behaviours.set(bad ?? "", "fail");

    const report = await reconciler.tick();

    expect(report).toMatchObject({ attempted: 2, failed: 1, committed: 1 });
    expect(world.markers.has(bad ?? "")).toBe(false);
    expect(world.fulfilments.find((f) => f.id === bad)?.ledgered).toBe(false);
    expect(world.fulfilments.find((f) => f.id === good)?.ledgered).toBe(true);
    expect(world.markers.has(good ?? "")).toBe(true);
  });

  it("a lost marker race (a concurrent reconciler wrote it first) rolls back and counts a noop, not a failure", async () => {
    const { world, reconciler, logger } = setup();
    const [id] = world.seed(PLATFORM, 1);
    world.markerStore.recordIfNew.mockResolvedValueOnce(false);

    const report = await reconciler.tick();

    expect(report).toMatchObject({ attempted: 1, noop: 1, failed: 0, committed: 0 });
    expect(world.fulfilments.find((f) => f.id === id)?.ledgered).toBe(false); // the whole tx rolled back
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("every line already committed is a noop (a live consumer won between the read and the lock)", async () => {
    const { world, reconciler } = setup();
    const [id] = world.seed(PLATFORM, 1);
    world.behaviours.set(id ?? "", "dupe");

    const report = await reconciler.tick();

    expect(report).toMatchObject({ attempted: 1, noop: 1, zeroEffect: 0, committed: 0 });
    expect(world.markers.has(id ?? "")).toBe(true);
  });
});

describe("outcome counters", () => {
  it.each([
    ["commit", { committed: 1, zeroEffect: 0, shortfall: 0, notReserved: 0, ambiguousVariant: 0 }],
    [
      "not_reserved",
      { committed: 0, zeroEffect: 1, shortfall: 0, notReserved: 1, ambiguousVariant: 0 },
    ],
    [
      "ambiguous",
      { committed: 0, zeroEffect: 1, shortfall: 0, notReserved: 0, ambiguousVariant: 1 },
    ],
    [
      "shortfall",
      { committed: 1, zeroEffect: 0, shortfall: 1, notReserved: 0, ambiguousVariant: 0 },
    ],
    ["zero", { committed: 0, zeroEffect: 1, shortfall: 0, notReserved: 0, ambiguousVariant: 0 }],
  ] as const)("%s", async (behaviour, expected) => {
    const { world, reconciler } = setup();
    const [id] = world.seed(PLATFORM, 1);
    world.behaviours.set(id ?? "", behaviour);

    const report = await reconciler.tick();

    expect(report).toMatchObject({ attempted: 1, failed: 0, noop: 0, ...expected });
    // an acknowledged anomaly is acknowledged: marker written, never selected again
    expect(world.markers.has(id ?? "")).toBe(true);
    expect((await reconciler.tick()).scanned).toBe(0);
  });

  it("attempted = committed + zeroEffect + noop + failed", async () => {
    const { world, reconciler } = setup();
    const ids = world.seed(PLATFORM, 6);
    world.behaviours.set(ids[1] ?? "", "zero");
    world.behaviours.set(ids[2] ?? "", "fail");
    world.behaviours.set(ids[3] ?? "", "dupe");
    world.behaviours.set(ids[4] ?? "", "not_reserved");

    const r = await reconciler.tick();

    expect(r.attempted).toBe(6);
    expect(r.committed + r.zeroEffect + r.noop + r.failed).toBe(r.attempted);
  });
});

describe("candidate query (keyset, no lookback)", () => {
  it("runs inside a tenant-scoped transaction, with the tenant bound and the exact candidate predicate", async () => {
    const { world, reconciler } = setup();
    world.seed(PLATFORM, 1);

    await reconciler.tick();

    const query = world.queries[0];
    expect(query?.scope).toBe(PLATFORM);
    const sql = (query?.sql ?? "").replace(/\s+/g, " ");
    expect(sql).toContain('"fulfillment"."fulfillment_orders"');
    expect(sql).toContain("fo.tenant_id = ?");
    expect(sql).toContain("fo.dispatched_at IS NOT NULL");
    expect(sql).toContain('"inventory"."inventory_adjustments"');
    expect(sql).toContain("a.kind = 'order_shipment'");
    expect(sql).toContain("a.fulfillment_order_id = fo.id");
    expect(sql).toContain('"platform"."inbox_processed_events"');
    // SQL parity with the admin-side settlement read, which binds the SAME constant (A2 5.5: the candidate predicate
    // and the pending predicate must key the marker identically)
    expect(sql).toContain(`p.consumer_group = '${ADMIN_RECONCILE_GROUP}'`);
    expect(sql).toContain("p.message_id = fo.id");
    expect(sql).toContain("(fo.dispatched_at, fo.id) > (");
    expect(sql).toContain("ORDER BY fo.dispatched_at ASC, fo.id ASC");
    expect(sql).toContain("LIMIT ?");
    // values travel as bound parameters, never inside the statement text
    expect(sql).not.toContain(PLATFORM);
    expect(query?.values[0]).toBe(PLATFORM);
  });

  it("has NO lookback and no settle delay in the statement", async () => {
    const { world, reconciler } = setup();
    world.seed(PLATFORM, 1);

    await reconciler.tick();

    const sql = world.queries[0]?.sql ?? "";
    expect(sql).not.toMatch(/interval|now\s*\(|current_timestamp|lookback|days?\b/i);
  });

  it("attempts a fulfilment dispatched seconds ago AND one dispatched 400 days ago", async () => {
    const { world, reconciler } = setup();
    const [ancient] = world.seed(PLATFORM, 1, { ageMs: 400 * 86_400_000, from: 0 });
    const [fresh] = world.seed(PLATFORM, 1, { ageMs: 3_000, from: 1 });

    const report = await reconciler.tick();

    expect(world.attempts.map((a) => a.id)).toEqual([ancient, fresh]);
    expect(report.committed).toBe(2);
  });

  it("orders by (dispatched_at, id): oldest first, id breaks a tie", async () => {
    const { world, reconciler } = setup();
    world.seed(PLATFORM, 4, { sameInstant: true });

    await reconciler.tick();

    expect(world.attempts.map((a) => a.id)).toEqual([...world.attempts.map((a) => a.id)].sort());
  });

  it("a fulfilment with a ledger row, or with a reconcile marker, is not selected", async () => {
    const { world, reconciler } = setup();
    const [ledgered, marked, open] = world.seed(PLATFORM, 3);
    const row = world.fulfilments.find((f) => f.id === ledgered);
    if (row) row.ledgered = true;
    world.markers.add(marked ?? "");

    await reconciler.tick();

    expect(world.attempts.map((a) => a.id)).toEqual([open]);
  });
});

describe("continuation (cursor per tenant)", () => {
  it("advances the cursor past each slice, whatever the outcome, and passes the LAST row as the cursor", async () => {
    const { world, reconciler } = setup();
    const ids = world.seed(PLATFORM, 25);
    for (const id of ids) world.behaviours.set(id, "fail"); // failing rows stay candidates

    const report = await reconciler.tick();

    expect(report).toMatchObject({ scanned: 25, attempted: 25, failed: 25 });
    // 3 visits: 10, 10, then a short page of 5 that ends the traversal
    expect(world.queries).toHaveLength(3);
    expect(world.queries[0]?.values.slice(1, 4)).toEqual([null, null, null]);
    expect(world.queries[1]?.values[1]).toBe(
      world.fulfilments.find((f) => f.id === ids[9])?.dispatchedAt.toISOString(),
    );
    expect(world.queries[1]?.values[3]).toBe(ids[9]);
    expect(world.queries[2]?.values[3]).toBe(ids[19]);
    expect(world.queries.map((q) => q.values[4])).toEqual([10, 10, 10]);
  });

  it("a short page wraps the cursor, so rows left behind by a failure are retried on the next traversal", async () => {
    const { world, reconciler } = setup();
    const [bad, good] = world.seed(PLATFORM, 2);
    world.behaviours.set(bad ?? "", "fail");

    await reconciler.tick();
    expect(world.attempts.map((a) => a.id)).toEqual([bad, good]);

    world.behaviours.delete(bad ?? "");
    const second = await reconciler.tick();

    expect(world.queries.at(-1)?.values.slice(1, 4)).toEqual([null, null, null]); // wrapped
    expect(second).toMatchObject({ attempted: 1, committed: 1 });
    expect(world.attempts.at(-1)?.id).toBe(bad);
    expect(world.markers.has(bad ?? "")).toBe(true);
  });

  it("does not skip or repeat rows that share a dispatch instant (the keyset carries the id)", async () => {
    const { world, reconciler } = setup();
    const ids = world.seed(PLATFORM, 15, { sameInstant: true });
    for (const id of ids) world.behaviours.set(id, "fail");

    await reconciler.tick();

    expect(world.attempts.map((a) => a.id)).toEqual(ids);
  });

  it("a fresh reconciler (process restart) starts from the oldest candidate again, idempotently", async () => {
    const world = buildWorld();
    const ids = world.seed(PLATFORM, 12);
    for (const id of ids) world.behaviours.set(id, "fail");
    const first = setup({ world }).reconciler;
    await first.tick();
    world.attempts.length = 0;
    world.queries.length = 0;

    await setup({ world }).reconciler.tick();

    expect(world.queries[0]?.values.slice(1, 4)).toEqual([null, null, null]);
    expect(world.attempts[0]?.id).toBe(ids[0]);
  });

  it("starvation: 250 zero-effect fulfilments older than one committable are cleared by markers; the committable is committed in the second tick", async () => {
    const { world, reconciler } = setup();
    const zero = world.seed(PLATFORM, 250, { ageMs: 90 * 86_400_000 });
    for (const id of zero) world.behaviours.set(id, "zero");
    const [target] = world.seed(PLATFORM, 1, { from: 5_000, ageMs: 60_000 });

    const first = await reconciler.tick();
    expect(first.attempted).toBe(200);
    expect(world.fulfilments.find((f) => f.id === target)?.ledgered).toBe(false);

    const second = await reconciler.tick();
    expect(second).toMatchObject({ attempted: 51, zeroEffect: 50, committed: 1 });
    expect(world.fulfilments.find((f) => f.id === target)?.ledgered).toBe(true);
    expect(world.markers.size).toBe(251);
  });
});

describe("global bounds and round-robin", () => {
  it("5 tenants x 100 candidates: at most 200 attempts in a tick, 10 per visit, every tenant progresses in tick 1", async () => {
    const tenants = ["shop-a", "shop-b", "shop-c", "shop-d", "shop-e"];
    const { world, reconciler } = setup({ mode: "multi", directoryIds: tenants });
    for (const tenant of tenants) {
      for (const id of world.seed(tenant, 100)) world.behaviours.set(id, "zero");
    }

    const report = await reconciler.tick();

    expect(report.attempted).toBe(200);
    for (const tenant of tenants) {
      expect(world.attempts.filter((a) => a.tenantId === tenant)).toHaveLength(40);
    }
    // never more than 10 rows per visit
    expect(Math.max(...world.queries.map((q) => Number(q.values[4])))).toBe(10);
    expect(report.deferred).toBe(5); // all five still have candidates left
  });

  it("is strictly sequential (never two attempts in flight)", async () => {
    const { world, reconciler } = setup({ mode: "multi", directoryIds: ["shop-a", "shop-b"] });
    world.seed("shop-a", 5);
    world.seed("shop-b", 5);
    let inFlight = 0;
    let max = 0;
    world.cleanup.commitDispatchedById.mockImplementation(async () => {
      inFlight += 1;
      max = Math.max(max, inFlight);
      await Promise.resolve();
      await Promise.resolve();
      inFlight -= 1;
      return { skipped: "order_not_found" } as const;
    });

    await reconciler.tick();

    expect(world.cleanup.commitDispatchedById).toHaveBeenCalledTimes(10);
    expect(max).toBe(1);
  });

  it("tenants the budget did not reach are served FIRST on the next tick (round-robin continuation)", async () => {
    const tenants = Array.from({ length: 25 }, (_, i) => `shop-${String(i).padStart(2, "0")}`);
    const { world, reconciler } = setup({ mode: "multi", directoryIds: tenants });
    for (const tenant of tenants) {
      for (const id of world.seed(tenant, 100)) world.behaviours.set(id, "zero");
    }

    const first = await reconciler.tick();
    const reached = new Set(world.attempts.map((a) => a.tenantId));
    expect(first.attempted).toBe(200);
    expect(reached.size).toBe(20); // 20 tenants x 10 = 200; five were not reached
    const starved = tenants.filter((t) => !reached.has(t));
    expect(starved).toEqual(tenants.slice(20));
    expect(first.deferred).toBe(26); // 25 shops + the platform tenant (once per cycle start)

    world.attempts.length = 0;
    await reconciler.tick();

    for (const tenant of starved) {
      expect(world.attempts.filter((a) => a.tenantId === tenant).length).toBeGreaterThanOrEqual(10);
    }
  });

  it("an empty first tenant does not block the next tenant's progress", async () => {
    const { world, reconciler } = setup({ mode: "multi", directoryIds: ["shop-a", "shop-b"] });
    const [target] = world.seed("shop-b", 1);

    const report = await reconciler.tick();

    expect(report).toMatchObject({ tenantsVisited: 3, committed: 1 }); // a, b and the platform tenant
    expect(world.fulfilments.find((f) => f.id === target)?.ledgered).toBe(true);
  });

  it("a candidate query that fails for one tenant is counted and logged, and the other tenants still run", async () => {
    const { world, reconciler, logger } = setup({
      mode: "multi",
      directoryIds: ["shop-a", "shop-b"],
    });
    world.failQueryFor.add("shop-a");
    world.seed("shop-a", 2);
    world.seed("shop-b", 2);

    const report = await reconciler.tick();

    expect(report).toMatchObject({ tenantErrors: 1, committed: 2, tenantsVisited: 3 });
    expect(logger.error).toHaveBeenCalledWith(
      "inventory.shipment_commit.reconcile_tenant_failed",
      expect.objectContaining({ tenantId: "shop-a" }),
    );
    expect(report.deferred).toBe(0); // the failing tenant is not "unfinished work", it is reported as an error
  });
});

describe("tenant discovery", () => {
  it("single mode: exactly the configured (platform) tenant, no directory read", async () => {
    const { world, reconciler, readDirectory } = setup({
      mode: "single",
      directoryIds: ["x", "y"],
    });
    world.seed(PLATFORM, 1);
    world.seed("x", 1);

    const report = await reconciler.tick();

    expect(readDirectory).not.toHaveBeenCalled();
    expect(visitedTenants(world)).toEqual([PLATFORM]);
    expect(report.tenantsVisited).toBe(1);
  });

  it("multi mode: reads at most one directory page, sized so the platform scope still fits the 50 (suspended or not: the reader does not filter)", async () => {
    const { readDirectory, reconciler } = setup({ mode: "multi", directoryIds: ["a", "b"] });

    await reconciler.tick();

    expect(readDirectory).toHaveBeenCalledTimes(1);
    expect(readDirectory).toHaveBeenCalledWith(undefined, 49);
  });

  it("pages a 120-row directory over three ticks — 49 + the platform scope, 50, 21 — then wraps, never above 50 scopes a tick", async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `shop-${String(i + 1).padStart(3, "0")}`);
    const { reconciler, readDirectory, world } = setup({ mode: "multi", directoryIds: ids });

    const reports = [];
    const scopesPerTick: string[][] = [];
    for (let i = 0; i < 4; i += 1) {
      const before = world.queries.length;
      reports.push(await reconciler.tick());
      scopesPerTick.push([...new Set(world.queries.slice(before).map((q) => String(q.values[0])))]);
    }

    expect(readDirectory.mock.calls).toEqual([
      [undefined, 49],
      ["shop-049", 50],
      ["shop-099", 50],
      [undefined, 49],
    ]);
    // the platform scope is INSIDE the 50, once at the start of each directory cycle (ticks 1 and 4)
    expect(reports.map((r) => r.tenantsVisited)).toEqual([50, 50, 21, 50]);
    expect(scopesPerTick.map((scopes) => scopes.length)).toEqual([50, 50, 21, 50]);
    for (const report of reports) expect(report.tenantsVisited).toBeLessThanOrEqual(50);
    expect(scopesPerTick.map((scopes) => scopes.includes(PLATFORM))).toEqual([
      true,
      false,
      false,
      true,
    ]);
    // every directory tenant AND the platform scope (not in the directory) were covered in the first cycle
    const firstCycle = new Set(scopesPerTick.slice(0, 3).flat());
    expect(firstCycle).toEqual(new Set([...ids, PLATFORM]));
  });

  it("50 empty merchant scopes plus a platform scope outside the directory: 50 on tick 1, the last shop alone on tick 2, then the cycle restarts", async () => {
    const ids = Array.from({ length: 50 }, (_, i) => `shop-${String(i).padStart(2, "0")}`);
    const { reconciler, world } = setup({ mode: "multi", directoryIds: ids });

    const reports = [];
    const queried = [];
    for (let i = 0; i < 3; i += 1) {
      const before = world.queries.length;
      reports.push(await reconciler.tick());
      queried.push(new Set(world.queries.slice(before).map((q) => String(q.values[0]))).size);
    }

    expect(reports.map((r) => r.tenantsVisited)).toEqual([50, 1, 50]);
    expect(queried).toEqual([50, 1, 50]); // distinct tenant scopes actually queried: never 51
    expect(reports.every((r) => r.deferred === 0 && r.attempted === 0)).toBe(true);
  });

  it("a scope the attempt budget never reached is CARRIED (not skipped past) and served first, the platform scope included, with every tick under 50 scopes", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `shop-${String(i).padStart(2, "0")}`);
    const { reconciler, world, readDirectory } = setup({ mode: "multi", directoryIds: ids });
    for (const tenant of ids)
      for (const id of world.seed(tenant, 100)) world.behaviours.set(id, "zero");

    const first = await reconciler.tick();
    // 200 attempts / 10 per visit = 20 visits: shop-20..29 and the platform scope were not reached
    expect(first.attempted).toBe(200);
    expect(new Set(world.attempts.map((a) => a.tenantId)).size).toBe(20);
    expect(visitedTenants(world)).not.toContain(PLATFORM);
    expect(first.deferred).toBe(31);

    // a directory outage does not lose the obligation either (the plan is committed only once the read succeeded)
    readDirectory.mockRejectedValueOnce(new Error("directory unreachable"));
    await expect(reconciler.tick()).rejects.toThrow("directory unreachable");

    world.attempts.length = 0;
    world.queries.length = 0;
    const second = await reconciler.tick();
    expect(second.tenantsVisited).toBeLessThanOrEqual(50);
    // the deferred merchants lead the tick and the platform scope is read exactly once in it
    expect(world.attempts.slice(0, 100).every((a) => ids.indexOf(a.tenantId) >= 20)).toBe(true);
    expect(world.queries.filter((q) => q.values[0] === PLATFORM)).toHaveLength(1);
    for (const tenant of ids.slice(20)) {
      expect(world.attempts.filter((a) => a.tenantId === tenant).length).toBeGreaterThanOrEqual(10);
    }
  });

  it("120 shops with backlog and the platform scope outside the directory: every tick <= 50 scopes, nobody dropped, every fulfilment settled", async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `shop-${String(i + 1).padStart(3, "0")}`);
    const { reconciler, world } = setup({ mode: "multi", directoryIds: ids });
    for (const tenant of ids)
      for (const id of world.seed(tenant, 5)) world.behaviours.set(id, "zero");
    world.seed(PLATFORM, 3);

    const visitedPerTick: number[] = [];
    let ticks = 0;
    while (world.markers.size < 120 * 5 + 3 && ticks < 40) {
      const before = world.queries.length;
      const report = await reconciler.tick();
      ticks += 1;
      expect(report.tenantsVisited).toBeLessThanOrEqual(50);
      visitedPerTick.push(
        new Set(world.queries.slice(before).map((q) => String(q.values[0]))).size,
      );
    }

    expect(Math.max(...visitedPerTick)).toBeLessThanOrEqual(50);
    expect(world.markers.size).toBe(120 * 5 + 3); // every deferred tenant (and the platform scope) was eventually served
    expect(ticks).toBeLessThan(40);
  });

  it("a tick stopped before any visit carries its WHOLE list: the next tick reads no directory page and serves it first", async () => {
    const ids = Array.from({ length: 120 }, (_, i) => `shop-${String(i + 1).padStart(3, "0")}`);
    const { reconciler, readDirectory, world } = setup({ mode: "multi", directoryIds: ids });

    const stopped = await reconciler.tick({ shouldStop: () => true });
    expect(stopped).toMatchObject({ stopped: true, tenantsVisited: 0, deferred: 50 });

    const next = await reconciler.tick();

    expect(readDirectory).toHaveBeenCalledTimes(1); // the carried 50 filled the tick: no second page read
    expect(next.tenantsVisited).toBe(50);
    expect(new Set(world.queries.map((q) => String(q.values[0]))).has(PLATFORM)).toBe(true);
    expect(next.deferred).toBe(0);
  });

  it("visits the platform tenant once per cycle, deduplicated when the directory already lists it", async () => {
    const { world, reconciler } = setup({ mode: "multi", directoryIds: ["a", PLATFORM] });

    await reconciler.tick();

    expect(world.queries.filter((q) => q.values[0] === PLATFORM)).toHaveLength(1);
  });

  it("a directory read that fails fails the tick (the timer logs it) and does not advance the cursor", async () => {
    const { reconciler, readDirectory } = setup({ mode: "multi", directoryIds: ["a"] });
    readDirectory.mockRejectedValueOnce(new Error("directory unreachable"));

    await expect(reconciler.tick()).rejects.toThrow("directory unreachable");
    await reconciler.tick();

    expect(readDirectory.mock.calls.map((c) => c[0])).toEqual([undefined, undefined]);
  });

  it("with the real directory reader the platform scope reads tenancy.tenants and each attempt runs as the merchant", async () => {
    const world = buildWorld();
    const [id] = world.seed("shop-a", 1);
    const scopes: string[] = [];
    const base = world.prisma.$transaction;
    const prisma = {
      $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>, options?: unknown) =>
        base(async (tx: FakeTx) => {
          const original = tx.$executeRaw;
          const wrapped = Object.assign(tx, {
            $executeRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
              scopes.push(String(v[0]));
              return original(s, ...v);
            },
            tenant: { findMany: async () => [{ id: "shop-a" }] },
          });
          return fn(wrapped);
        }, options),
      ),
    };
    const core = {
      prisma,
      platformTenantId: PLATFORM,
      logger: buildLogger(),
      clock: { now: () => new Date(T0) },
      config: { TENANT_MODE: "multi" },
    } as unknown as RuntimeCore;
    const reconciler = buildShipmentCommitReconciler(core, {
      cleanup: world.cleanup,
      markers: world.markerStore,
    });

    await reconciler.tick();

    expect(scopes[0]).toBe(PLATFORM); // the directory read
    expect(scopes.slice(1)).toEqual(expect.arrayContaining(["shop-a"]));
    expect(world.attempts.map((a) => a.id)).toEqual([id]);
    expect(world.attempts[0]?.scope).toBe("shop-a");
  });
});

describe("reporting", () => {
  it("logs one counts-only line per tick, INCLUDING a tick with nothing to do", async () => {
    const { reconciler, logger } = setup();

    const report = await reconciler.tick();

    expect(report).toMatchObject({
      tenantsVisited: 1,
      scanned: 0,
      attempted: 0,
      committed: 0,
      failed: 0,
      deferred: 0,
      stopped: false,
    });
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith("inventory.shipment_commit.reconcile", report);
  });

  it("the report carries counts only (no ids) and a duration measured on the injected clock", async () => {
    const { world, reconciler, logger } = setup();
    world.seed(PLATFORM, 2);
    let reads = 0;
    const timed = Object.assign(world.clock, {});
    Object.defineProperty(timed, "at", {
      get: () => T0 + 250 * reads++,
      configurable: true,
    });

    const report = await reconciler.tick();

    expect(report.durationMs).toBeGreaterThan(0);
    const logged = JSON.stringify(logger.info.mock.calls);
    expect(logged).not.toContain("shop");
    expect(logged).not.toContain(world.fulfilments[0]?.id ?? "?");
    expect(Object.keys(report).sort()).toEqual(
      [
        "ambiguousVariant",
        "attempted",
        "committed",
        "deferred",
        "durationMs",
        "failed",
        "noop",
        "notReserved",
        "scanned",
        "shortfall",
        "stopped",
        "tenantErrors",
        "tenantsVisited",
        "zeroEffect",
      ].sort(),
    );
  });

  it("a failed attempt is logged with ids only, never an error message that could carry data", async () => {
    const { world, reconciler, logger } = setup();
    const [id] = world.seed(PLATFORM, 1);
    world.behaviours.set(id ?? "", "fail");

    await reconciler.tick();

    expect(logger.warn).toHaveBeenCalledWith("inventory.shipment_commit.reconcile_attempt_failed", {
      tenantId: PLATFORM,
      fulfillmentOrderId: id,
      error: "Error",
    });
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("stock commit failed");
  });

  it("rate-limits the per-fulfilment failure warning to once an hour while the counters keep counting", async () => {
    const { world, reconciler, logger } = setup();
    const [id] = world.seed(PLATFORM, 1);
    world.behaviours.set(id ?? "", "fail");

    const reports = [];
    reports.push(await reconciler.tick());
    world.clock.at += 10 * 60_000;
    reports.push(await reconciler.tick());
    world.clock.at += 10 * 60_000;
    reports.push(await reconciler.tick());
    expect(reports.map((r) => r.failed)).toEqual([1, 1, 1]);
    expect(logger.warn).toHaveBeenCalledTimes(1);

    world.clock.at += 61 * 60_000;
    await reconciler.tick();
    expect(logger.warn).toHaveBeenCalledTimes(2);
  });
});

describe("stopping", () => {
  it("finishes the CURRENT attempt, starts no further one, and reports stopped", async () => {
    const { world, reconciler } = setup({ mode: "multi", directoryIds: ["shop-a", "shop-b"] });
    const ids = world.seed("shop-a", 5);
    world.seed("shop-b", 5);
    let stop = false;
    world.cleanup.commitDispatchedById.mockImplementationOnce(async (_t, id, tx) => {
      stop = true; // shutdown arrives while this attempt is running
      (tx as FakeTx).pendingLedger.push(id);
      return { result: world.resultOf(id, [world.line("committed", 2)], 1) };
    });

    const report = await reconciler.tick({ shouldStop: () => stop });

    expect(world.cleanup.commitDispatchedById).toHaveBeenCalledTimes(1);
    expect(world.markers.has(ids[0] ?? "")).toBe(true); // the in-flight attempt completed, marker included
    expect(report).toMatchObject({ attempted: 1, committed: 1, stopped: true });
  });

  it("does not start a tick's work at all when asked to stop beforehand, yet still reports", async () => {
    const { world, reconciler, logger } = setup();
    world.seed(PLATFORM, 3);

    const report = await reconciler.tick({ shouldStop: () => true });

    expect(report).toMatchObject({ attempted: 0, stopped: true });
    expect(world.cleanup.commitDispatchedById).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledWith("inventory.shipment_commit.reconcile", report);
  });

  it("keeps the cursor of an interrupted slice after the last attempted row", async () => {
    const { world, reconciler } = setup();
    const ids = world.seed(PLATFORM, 5);
    for (const id of ids) world.behaviours.set(id, "fail");
    let count = 0;
    world.cleanup.commitDispatchedById.mockImplementation(async () => {
      count += 1;
      throw new Error("x");
    });

    await reconciler.tick({ shouldStop: () => count >= 2 });
    world.queries.length = 0;
    await reconciler.tick();

    expect(world.queries[0]?.values[3]).toBe(ids[1]); // resumes after the second row
  });
});

describe("anomaly warnings of the reconciler's coordinator are rate-limited per (tenant, fulfilment, reason)", () => {
  const ANOMALY = "inventory.shipment_commit.ambiguous_variant";
  const HOUR = 60 * 60_000;

  /** The REAL `OrderStockCleanup` (the logging owner) over fake stores, reporting one ambiguous line per fulfilment. */
  function realCoordinator(world: World, logger: ReturnType<typeof buildLogger>) {
    const throttle = createAnomalyLogThrottle(logger as never, () => world.clock.at);
    const commit = vi.fn(async (input: { fulfillmentOrderId: string }) => ({
      ok: true as const,
      value: world.resultOf(input.fulfillmentOrderId, [world.line("ambiguous_variant")], 0),
    }));
    const cleanup = new OrderStockCleanup({
      fulfilments: {
        findById: async (id: string) =>
          ({
            id: { toString: () => id },
            orderRef: "order-1",
            dispatchedAt: new Date(T0),
            items: [{ productRef: { value: "p-1" }, quantity: 2 }],
          }) as never,
        findAllByOrderRef: async () => [],
      },
      orders: {
        findById: async () =>
          ({
            items: [
              {
                id: { toString: () => "line-1" },
                snapshot: { productId: "p-1", variantRef: null },
              },
            ],
          }) as never,
      },
      ledger: { findOrderShipments: async () => [] },
      commit: { executeIn: commit as never },
      release: { executeIn: vi.fn() as never },
      lockOrder: async () => ({ exists: true, open: true }),
      logger: throttle.logger as never,
    });
    return { cleanup, throttle, commit };
  }

  function wire(world: World) {
    const logger = buildLogger();
    const { cleanup, throttle, commit } = realCoordinator(world, logger);
    const core = {
      prisma: world.prisma,
      platformTenantId: PLATFORM,
      logger,
      clock: { now: () => new Date(world.clock.at) },
      config: { TENANT_MODE: "single" },
    } as unknown as RuntimeCore;
    const reconciler = buildShipmentCommitReconciler(core, {
      cleanup,
      anomalyLog: throttle,
      markers: world.markerStore,
    });
    const anomalies = (): number =>
      logger.warn.mock.calls.filter((call: unknown[]) => call[0] === ANOMALY).length;
    return { logger, reconciler, commit, anomalies };
  }

  it("a marker failure retried inside the hour warns ONCE, counts every attempt, and warns again after the hour", async () => {
    const world = buildWorld();
    const [id] = world.seed(PLATFORM, 1);
    world.markerStore.recordIfNew.mockRejectedValue(new Error("marker store down"));
    const { reconciler, commit, anomalies, logger } = wire(world);

    const first = await reconciler.tick();
    world.clock.at += 10 * 60_000;
    const second = await reconciler.tick();

    // both attempts really ran and are counted — the throttle filters log lines, never counters or work
    expect(commit).toHaveBeenCalledTimes(2);
    expect([first, second]).toEqual([
      expect.objectContaining({ attempted: 1, failed: 1, committed: 0 }),
      expect.objectContaining({ attempted: 1, failed: 1, committed: 0 }),
    ]);
    expect(anomalies()).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith(
      ANOMALY,
      expect.objectContaining({ fulfillmentOrderId: id }),
    );
    // the reconciler's own failure warning keeps its existing throttle: also once
    expect(
      logger.warn.mock.calls.filter(
        (call: unknown[]) => call[0] === "inventory.shipment_commit.reconcile_attempt_failed",
      ),
    ).toHaveLength(1);

    world.clock.at += HOUR; // more than an hour after the first warning
    const third = await reconciler.tick();
    expect(third).toMatchObject({ attempted: 1, failed: 1 });
    expect(commit).toHaveBeenCalledTimes(3);
    expect(anomalies()).toBe(2);
  });

  it("a lost marker race (noop) is throttled the same way, and still counted as a noop each time", async () => {
    const world = buildWorld();
    world.seed(PLATFORM, 1);
    world.markerStore.recordIfNew.mockResolvedValue(false);
    const { reconciler, anomalies } = wire(world);

    const reports = [await reconciler.tick(), await reconciler.tick()];

    expect(reports.map((r) => r.noop)).toEqual([1, 1]);
    expect(anomalies()).toBe(1);
  });

  it("is keyed per fulfilment: a second candidate's identical anomaly still warns", async () => {
    const world = buildWorld();
    world.seed(PLATFORM, 2);
    world.markerStore.recordIfNew.mockRejectedValue(new Error("marker store down"));
    const { reconciler, anomalies } = wire(world);

    await reconciler.tick();
    await reconciler.tick();

    expect(anomalies()).toBe(2); // one per fulfilment, not one per tick
  });

  it("the throttle itself: tenant, fulfilment and reason are all part of the key; other levels and fulfilment-less warnings pass through", async () => {
    const base = buildLogger();
    let at = T0;
    const throttle = createAnomalyLogThrottle(base as never, () => at);
    const warn = (tenant: string, fulfilment: string, reason: string): Promise<void> =>
      throttle.forTenant(tenant, async () => {
        throttle.logger.warn(reason, { fulfillmentOrderId: fulfilment });
      });

    await warn("t1", "f1", "inventory.shipment_commit.shortfall");
    await warn("t1", "f1", "inventory.shipment_commit.shortfall"); // same key: held back
    await warn("t2", "f1", "inventory.shipment_commit.shortfall"); // another tenant
    await warn("t1", "f2", "inventory.shipment_commit.shortfall"); // another fulfilment
    await warn("t1", "f1", "inventory.shipment_commit.not_reserved"); // another reason
    expect(base.warn).toHaveBeenCalledTimes(4);

    at += HOUR - 1;
    await warn("t1", "f1", "inventory.shipment_commit.shortfall");
    expect(base.warn).toHaveBeenCalledTimes(4); // still inside the hour
    at += 1;
    await warn("t1", "f1", "inventory.shipment_commit.shortfall");
    expect(base.warn).toHaveBeenCalledTimes(5); // the hour has passed

    throttle.logger.warn("no.fulfilment.id", { orderId: "o-1" });
    throttle.logger.warn("no.fulfilment.id", { orderId: "o-1" });
    throttle.logger.info("x");
    throttle.logger.info("x");
    throttle.logger.error("y");
    expect(base.warn).toHaveBeenCalledTimes(7);
    expect(base.info).toHaveBeenCalledTimes(2);
    expect(base.error).toHaveBeenCalledTimes(1);
  });
});
