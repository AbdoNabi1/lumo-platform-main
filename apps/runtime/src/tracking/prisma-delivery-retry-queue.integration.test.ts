import type { IdGenerator } from "@platform/contracts";
import { runReadScoped, runInTenantTransaction } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import type { DeliveryRetryEntry, EventRecord, StoredDestinationLookup } from "@platform/tracking";
import { beforeEach, describe, expect, it } from "vitest";
import { PrismaDeliveryRetryQueue } from "./prisma-delivery-retry-queue";

/**
 * Tracking P1-D2 + review findings B1/B4 against a real PostgreSQL:
 *
 * - the claim is `FOR UPDATE SKIP LOCKED` + a lease, so sweepers that claim at the same instant take DISJOINT rows;
 * - every claim writes a fresh `lease_token`, and settle / reschedule / release only apply while the row is still
 *   pending AND still holds the caller's token — a worker whose lease ran out cannot overwrite the next owner;
 * - the event record and its intent rows are written in ONE transaction, and a second append of the record (the base
 *   `(tenant, event)` key) resumes through the rows instead of failing or being acknowledged blind.
 *
 * Needs a migrated test database (including `20261205000000_tracking_delivery_retry`); skipped otherwise:
 *
 *   DATABASE_URL_TEST=postgresql://user:***@localhost:5432/lumo_test pnpm --filter @platform/runtime test
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

beforeEach(() => {
  expect.hasAssertions();
});

const idGenerator: IdGenerator = { generate: () => crypto.randomUUID() };
const T0 = new Date("2026-11-27T10:00:00.000Z");
const MINUTE = 60_000;
const DESTINATION = "ga4.mp.shop";

/** Every stored destination is still sendable (nothing disconnected since the record was written). */
const stillSendable: StoredDestinationLookup = (destination) => ({
  kind: "available",
  platform: destination.startsWith("meta") ? "meta" : "ga4",
});

/** What the previous release left: the base record only, two destinations rendered and unfinished. */
async function storeLegacyRecord(
  prisma: ReturnType<typeof createTestPrismaClient>,
  tenantId: string,
): Promise<void> {
  await runInTenantTransaction(prisma, tenantId, (tx) =>
    tx.trackingEventRecord.create({
      data: {
        id: crypto.randomUUID(),
        tenantId,
        eventId: "evt-001",
        dedupId: "lead_evt-001",
        eventName: "lead",
        capturedAt: T0,
        envelope: { eventId: "evt-001", timestamp: T0.toISOString() },
        consent: {},
        identity: {},
        versions: {},
        stageHistory: [],
        destinationHistory: [
          { destination: DESTINATION, status: "pending", attempts: [], renderedPayload: {} },
          { destination: "meta.capi.shop", status: "pending", attempts: [], renderedPayload: {} },
        ],
        state: "processing",
      },
    }),
  );
}

function entry(
  tenantId: string,
  n: number,
  overrides: Partial<DeliveryRetryEntry> = {},
): DeliveryRetryEntry {
  return {
    tenantId,
    eventId: `evt-${String(n).padStart(3, "0")}`,
    destination: DESTINATION,
    platform: "ga4",
    attempts: 1,
    eventTimestamp: new Date(T0.getTime() - 5 * MINUTE),
    windowExpiresAt: new Date(T0.getTime() + 72 * 60 * MINUTE),
    // staggered, all already due at T0
    nextRetryAt: new Date(T0.getTime() - (100 - n) * 1_000),
    lastError: "status 503",
    ...overrides,
  };
}

/** A minimal stored record: the JSON columns hold whatever the record carries. */
function record(
  tenantId: string,
  eventId: string,
  history: { destination: string; status: string }[],
): EventRecord {
  return {
    tenantId,
    eventId,
    dedupId: `lead_${eventId}`,
    eventName: "lead",
    capturedAt: T0.toISOString(),
    envelope: { eventId },
    consentSnapshot: {},
    identitySnapshot: {},
    hashStatus: "sha256",
    versions: {},
    stageHistory: [],
    destinationHistory: history.map((item) => ({
      ...item,
      destinationVersion: 1,
      mappingKey: "m",
      mappingVersion: 1,
      renderedPayload: {},
      attempts: [],
    })),
    state: "processing",
    updatedAt: T0.toISOString(),
  } as unknown as EventRecord;
}

type Prisma = ReturnType<typeof createTestPrismaClient>;

/** Seeds intent rows directly (the adapter's own writes are the subject of the tests below). */
async function seed(
  prisma: Prisma,
  tenantId: string,
  entries: readonly DeliveryRetryEntry[],
): Promise<void> {
  await runInTenantTransaction(prisma, tenantId, (tx) =>
    tx.trackingDeliveryRetry.createMany({
      data: entries.map((item) => ({
        id: crypto.randomUUID(),
        tenantId: item.tenantId,
        eventId: item.eventId,
        destination: item.destination,
        platform: item.platform,
        status: "pending",
        attempts: item.attempts,
        eventTimestamp: item.eventTimestamp,
        windowExpiresAt: item.windowExpiresAt,
        nextRetryAt: item.nextRetryAt,
        lastError: item.lastError,
        createdAt: T0,
        updatedAt: T0,
      })),
    }),
  );
}

const rowsOf = (prisma: Prisma, tenantId: string) =>
  runReadScoped(prisma, tenantId, (tx) =>
    tx.trackingDeliveryRetry.findMany({ where: { tenantId }, orderBy: { eventId: "asc" } }),
  );

/** One event's rows, ordered by destination (the order the event-id sort leaves open). */
const rowsByDestination = async (prisma: Prisma, tenantId: string) =>
  (await rowsOf(prisma, tenantId)).sort((a, b) => a.destination.localeCompare(b.destination));

describe.runIf(Boolean(databaseUrl))("tracking.delivery_retries (integration)", () => {
  it("two (or more) sweepers claiming at once never take the same row", async () => {
    const prisma = createTestPrismaClient(databaseUrl);
    const suffix = crypto.randomUUID();
    const tenantA = `tenant-itest-retry-a-${suffix}`;
    const tenantB = `tenant-itest-retry-b-${suffix}`;
    try {
      const queue = new PrismaDeliveryRetryQueue(prisma, idGenerator);
      await seed(
        prisma,
        tenantA,
        Array.from({ length: 40 }, (_, n) => entry(tenantA, n)),
      );
      await seed(
        prisma,
        tenantB,
        Array.from({ length: 10 }, (_, n) => entry(tenantB, n)),
      );

      const seen = new Map<string, number>();
      for (let round = 0; round < 10; round += 1) {
        const batches = await Promise.all(
          [1, 2, 3, 4].map(() => queue.claimDue({ limit: 20, now: T0, leaseMs: 10 * MINUTE })),
        );
        const claimedThisRound = batches.flat();
        if (claimedThisRound.length === 0) break;
        for (const claimed of claimedThisRound) {
          const key = `${claimed.tenantId}|${claimed.eventId}`;
          seen.set(key, (seen.get(key) ?? 0) + 1);
          expect(claimed.leaseToken).toEqual(expect.any(String));
        }
      }

      const mine = [...seen.entries()].filter(([key]) => key.includes(suffix));
      expect(mine).toHaveLength(50);
      expect(mine.filter(([, times]) => times !== 1)).toEqual([]);
    } finally {
      await prisma.$disconnect();
    }
  }, 60_000);

  it("a claimed row stays reserved until its lease runs out, then comes due again under a NEW token", async () => {
    const prisma = createTestPrismaClient(databaseUrl);
    const tenantId = `tenant-itest-retry-lease-${crypto.randomUUID()}`;
    try {
      const queue = new PrismaDeliveryRetryQueue(prisma, idGenerator);
      await seed(prisma, tenantId, [entry(tenantId, 1)]);

      // The claim is global (oldest due rows of ANY tenant first, capped at `limit`) and the database is
      // shared with the test above, whose 50 rows come due again at T0 + 10 min with the very same lease
      // time as this row. A small limit would let them take every slot, so the limit leaves room for all.
      const limit = 1_000;
      const first = await queue.claimDue({ limit, now: T0, leaseMs: 10 * MINUTE });
      const mineFirst = first.filter((claimed) => claimed.tenantId === tenantId);
      expect(mineFirst).toHaveLength(1);

      const during = await queue.claimDue({
        limit,
        now: new Date(T0.getTime() + 5 * MINUTE),
        leaseMs: 10 * MINUTE,
      });
      expect(during.filter((claimed) => claimed.tenantId === tenantId)).toHaveLength(0);

      const after = await queue.claimDue({
        limit,
        now: new Date(T0.getTime() + 11 * MINUTE),
        leaseMs: 10 * MINUTE,
      });
      const mineAfter = after.filter((claimed) => claimed.tenantId === tenantId);
      expect(mineAfter).toHaveLength(1);
      expect(mineAfter[0]?.leaseToken).not.toBe(mineFirst[0]?.leaseToken);
    } finally {
      await prisma.$disconnect();
    }
  }, 30_000);

  it("does not claim rows that are not yet due, or already settled", async () => {
    const prisma = createTestPrismaClient(databaseUrl);
    const tenantId = `tenant-itest-retry-settle-${crypto.randomUUID()}`;
    try {
      const queue = new PrismaDeliveryRetryQueue(prisma, idGenerator);
      await seed(prisma, tenantId, [
        entry(tenantId, 1),
        entry(tenantId, 2),
        entry(tenantId, 3, { nextRetryAt: new Date(T0.getTime() + 30 * MINUTE) }),
      ]);
      const claimed = (await queue.claimDue({ limit: 1_000, now: T0, leaseMs: MINUTE })).filter(
        (row) => row.tenantId === tenantId,
      );
      expect(claimed.map((row) => row.eventId).sort()).toEqual(["evt-001", "evt-002"]);
      const token = (eventId: string) => claimed.find((row) => row.eventId === eventId)!.leaseToken;
      await queue.markDelivered(
        { tenantId, eventId: "evt-001", destination: DESTINATION },
        token("evt-001"),
        T0,
      );
      await queue.markDeadLettered(
        { tenantId, eventId: "evt-002", destination: DESTINATION },
        token("evt-002"),
        "window_expired",
        T0,
      );

      const again = await queue.claimDue({ limit: 1_000, now: T0, leaseMs: MINUTE });
      expect(again.filter((row) => row.tenantId === tenantId)).toEqual([]);

      const rows = await rowsOf(prisma, tenantId);
      expect(rows.map((row) => [row.eventId, row.status, row.deadLetterReason])).toEqual([
        ["evt-001", "delivered", null],
        ["evt-002", "dead_lettered", "window_expired"],
        ["evt-003", "pending", null],
      ]);
    } finally {
      await prisma.$disconnect();
    }
  }, 30_000);

  it("a settlement presenting a stale lease token changes nothing; the current owner's applies (B4)", async () => {
    const prisma = createTestPrismaClient(databaseUrl);
    const tenantId = `tenant-itest-retry-fence-${crypto.randomUUID()}`;
    try {
      const queue = new PrismaDeliveryRetryQueue(prisma, idGenerator);
      const key = { tenantId, eventId: "evt-001", destination: DESTINATION };
      await seed(prisma, tenantId, [entry(tenantId, 1)]);
      const limit = 1_000;
      const mine = async (now: Date) =>
        (await queue.claimDue({ limit, now, leaseMs: 10 * MINUTE })).find(
          (claimed) => claimed.tenantId === tenantId,
        );

      const stale = await mine(T0);
      const current = await mine(new Date(T0.getTime() + 11 * MINUTE)); // the lease ran out; a second worker took it
      expect(stale?.leaseToken).toBeDefined();
      expect(current?.leaseToken).toBeDefined();
      expect(current?.leaseToken).not.toBe(stale?.leaseToken);

      const later = new Date(T0.getTime() + 12 * MINUTE);
      expect(await queue.markDelivered(key, stale!.leaseToken, later)).toBe(false);
      expect(await queue.markDeadLettered(key, stale!.leaseToken, "late", later)).toBe(false);
      expect(
        await queue.reschedule(
          key,
          stale!.leaseToken,
          { attempts: 9, nextRetryAt: later, lastError: "stale" },
          later,
        ),
      ).toBe(false);
      await queue.release([stale!], later);
      expect(await rowsOf(prisma, tenantId)).toMatchObject([
        {
          status: "pending",
          attempts: 1,
          leaseToken: current!.leaseToken,
          lastError: "status 503",
        },
      ]);

      // the owner reschedules: the token is cleared, so even ITS old token no longer works
      const next = new Date(T0.getTime() + 20 * MINUTE);
      expect(
        await queue.reschedule(
          key,
          current!.leaseToken,
          { attempts: 2, nextRetryAt: next, lastError: "status 502" },
          later,
        ),
      ).toBe(true);
      expect(await queue.markDelivered(key, current!.leaseToken, later)).toBe(false);
      const rows = await rowsOf(prisma, tenantId);
      expect(rows[0]).toMatchObject({ status: "pending", attempts: 2, leaseToken: null });
      expect(rows[0]?.nextRetryAt.getTime()).toBe(next.getTime());

      // claim again and deliver with the right token
      const third = await mine(new Date(T0.getTime() + 21 * MINUTE));
      expect(await queue.markDelivered(key, third!.leaseToken, later)).toBe(true);
      expect((await rowsOf(prisma, tenantId))[0]).toMatchObject({
        status: "delivered",
        leaseToken: null,
      });
    } finally {
      await prisma.$disconnect();
    }
  }, 30_000);

  it("release hands a claim back due now, only under its own token", async () => {
    const prisma = createTestPrismaClient(databaseUrl);
    const tenantId = `tenant-itest-retry-release-${crypto.randomUUID()}`;
    try {
      const queue = new PrismaDeliveryRetryQueue(prisma, idGenerator);
      await seed(prisma, tenantId, [entry(tenantId, 1), entry(tenantId, 2)]);
      const claimed = (
        await queue.claimDue({ limit: 1_000, now: T0, leaseMs: 10 * MINUTE })
      ).filter((row) => row.tenantId === tenantId);
      expect(claimed).toHaveLength(2);
      const [first, second] = claimed;

      const at = new Date(T0.getTime() + MINUTE);
      await queue.release([first!, { ...second!, leaseToken: "somebody-else" }], at);

      const rows = await rowsOf(prisma, tenantId);
      const byEvent = new Map(rows.map((row) => [row.eventId, row]));
      expect(byEvent.get(first!.eventId)).toMatchObject({ status: "pending", leaseToken: null });
      expect(byEvent.get(first!.eventId)?.nextRetryAt.getTime()).toBe(at.getTime());
      // the other claim was not released: still leased to its holder
      expect(byEvent.get(second!.eventId)?.leaseToken).toBe(second!.leaseToken);

      const again = (await queue.claimDue({ limit: 1_000, now: at, leaseMs: MINUTE })).filter(
        (row) => row.tenantId === tenantId,
      );
      expect(again.map((row) => row.eventId)).toEqual([first!.eventId]);
    } finally {
      await prisma.$disconnect();
    }
  }, 30_000);

  it("appends the record and one intent row per destination together, held by the first send (B1)", async () => {
    const prisma = createTestPrismaClient(databaseUrl);
    const tenantId = `tenant-itest-retry-append-${crypto.randomUUID()}`;
    try {
      const queue = new PrismaDeliveryRetryQueue(prisma, idGenerator);
      const out = await queue.appendWithIntents({
        record: record(tenantId, "evt-001", [
          { destination: DESTINATION, status: "pending" },
          { destination: "meta.capi.shop", status: "pending" },
        ]),
        intents: [
          entry(tenantId, 1, {
            attempts: 0,
            lastError: null,
            nextRetryAt: new Date(T0.getTime() + 10 * MINUTE),
          }),
          entry(tenantId, 1, {
            attempts: 0,
            lastError: null,
            destination: "meta.capi.shop",
            platform: "meta",
            nextRetryAt: new Date(T0.getTime() + 10 * MINUTE),
          }),
        ],
        leaseToken: "first-send",
        at: T0,
        lookup: stillSendable,
      });
      expect(out).toEqual({ kind: "appended" });

      const rows = await rowsOf(prisma, tenantId);
      expect(
        rows.map((row) => [row.destination, row.status, row.attempts, row.leaseToken]),
      ).toEqual([
        [DESTINATION, "pending", 0, "first-send"],
        ["meta.capi.shop", "pending", 0, "first-send"],
      ]);
      const stored = await runReadScoped(prisma, tenantId, (tx) =>
        tx.trackingEventRecord.findMany({ where: { tenantId } }),
      );
      expect(stored).toHaveLength(1);

      // held by the first send: a sweeper finds nothing due before its lease ends, then both rows
      const during = await queue.claimDue({
        limit: 1_000,
        now: new Date(T0.getTime() + 5 * MINUTE),
        leaseMs: MINUTE,
      });
      expect(during.filter((row) => row.tenantId === tenantId)).toEqual([]);
      const after = await queue.claimDue({
        limit: 1_000,
        now: new Date(T0.getTime() + 11 * MINUTE),
        leaseMs: MINUTE,
      });
      expect(after.filter((row) => row.tenantId === tenantId)).toHaveLength(2);
    } finally {
      await prisma.$disconnect();
    }
  }, 30_000);

  it("a second append of the same record resumes: no new record, rows left as they are, nothing acknowledged blind (B1)", async () => {
    const prisma = createTestPrismaClient(databaseUrl);
    const tenantId = `tenant-itest-retry-dup-${crypto.randomUUID()}`;
    try {
      const queue = new PrismaDeliveryRetryQueue(prisma, idGenerator);
      const stored = record(tenantId, "evt-001", [{ destination: DESTINATION, status: "pending" }]);
      const intents = [entry(tenantId, 1, { attempts: 0, lastError: null })];
      await queue.appendWithIntents({
        record: stored,
        intents,
        leaseToken: "first-send",
        at: T0,
        lookup: stillSendable,
      });

      const again = await queue.appendWithIntents({
        record: stored,
        intents,
        leaseToken: "second-send",
        at: new Date(T0.getTime() + MINUTE),
        lookup: stillSendable,
      });
      expect(again).toMatchObject({ kind: "duplicate", backfilled: 0 });

      const rows = await rowsOf(prisma, tenantId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.leaseToken).toBe("first-send"); // the first send still owns it
      const records = await runReadScoped(prisma, tenantId, (tx) =>
        tx.trackingEventRecord.findMany({ where: { tenantId } }),
      );
      expect(records).toHaveLength(1);
    } finally {
      await prisma.$disconnect();
    }
  }, 30_000);

  it("a record from before intent rows (no rows) gets them back, except for destinations it shows settled (B1)", async () => {
    const prisma = createTestPrismaClient(databaseUrl);
    const tenantId = `tenant-itest-retry-legacy-${crypto.randomUUID()}`;
    try {
      const queue = new PrismaDeliveryRetryQueue(prisma, idGenerator);
      // what the previous release left: the base record only
      await runInTenantTransaction(prisma, tenantId, (tx) =>
        tx.trackingEventRecord.create({
          data: {
            id: crypto.randomUUID(),
            tenantId,
            eventId: "evt-001",
            dedupId: "lead_evt-001",
            eventName: "lead",
            capturedAt: T0,
            envelope: {},
            consent: {},
            identity: {},
            versions: {},
            stageHistory: [],
            destinationHistory: [
              { destination: DESTINATION, status: "pending", attempts: [], renderedPayload: {} },
              {
                destination: "meta.capi.shop",
                status: "delivered",
                attempts: [],
                renderedPayload: {},
              },
            ],
            state: "processing",
          },
        }),
      );

      const out = await queue.appendWithIntents({
        record: record(tenantId, "evt-001", []),
        intents: [
          entry(tenantId, 1, { attempts: 0, lastError: null }),
          entry(tenantId, 1, {
            attempts: 0,
            lastError: null,
            destination: "meta.capi.shop",
            platform: "meta",
          }),
        ],
        leaseToken: "second-send",
        at: T0,
        lookup: stillSendable,
      });
      expect(out).toMatchObject({ kind: "duplicate", backfilled: 1, unavailable: [] });

      const rows = await rowsOf(prisma, tenantId);
      expect(
        rows.map((row) => [row.destination, row.status, row.attempts, row.leaseToken]),
      ).toEqual([[DESTINATION, "pending", 0, null]]);
      expect(rows[0]?.nextRetryAt.getTime()).toBe(T0.getTime()); // due now, held by nobody
      const due = await queue.claimDue({ limit: 1_000, now: T0, leaseMs: MINUTE });
      expect(due.filter((row) => row.tenantId === tenantId)).toHaveLength(1);
    } finally {
      await prisma.$disconnect();
    }
  }, 30_000);
  it("a duplicate append covers EVERY stored unfinished destination, not just the ones routed now (Q4)", async () => {
    const prisma = createTestPrismaClient(databaseUrl);
    const tenantId = `tenant-itest-retry-q4-${crypto.randomUUID()}`;
    try {
      const queue = new PrismaDeliveryRetryQueue(prisma, idGenerator);
      await storeLegacyRecord(prisma, tenantId);

      // routing now reaches GA4 only, yet Meta is still enabled: both stored destinations get a due row
      const out = await queue.appendWithIntents({
        record: record(tenantId, "evt-001", []),
        intents: [entry(tenantId, 1, { attempts: 0, lastError: null })],
        leaseToken: "second-send",
        at: T0,
        lookup: stillSendable,
      });
      expect(out).toMatchObject({ kind: "duplicate", backfilled: 2, unavailable: [] });

      const rows = await rowsByDestination(prisma, tenantId);
      expect(
        rows.map((row) => [row.destination, row.platform, row.status, row.leaseToken]),
      ).toEqual([
        [DESTINATION, "ga4", "pending", null],
        ["meta.capi.shop", "meta", "pending", null],
      ]);
      const due = await queue.claimDue({ limit: 1_000, now: T0, leaseMs: MINUTE });
      expect(due.filter((row) => row.tenantId === tenantId)).toHaveLength(2);
    } finally {
      await prisma.$disconnect();
    }
  }, 30_000);

  it("a stored destination disabled or removed since is settled as dead-lettered with a reason, never left without a row (Q4)", async () => {
    const prisma = createTestPrismaClient(databaseUrl);
    const tenantId = `tenant-itest-retry-q4-gone-${crypto.randomUUID()}`;
    try {
      const queue = new PrismaDeliveryRetryQueue(prisma, idGenerator);
      await storeLegacyRecord(prisma, tenantId);

      const lookup: StoredDestinationLookup = (destination) =>
        destination === "meta.capi.shop"
          ? { kind: "unavailable", reason: "destination_unavailable: removed" }
          : { kind: "available", platform: "ga4" };
      const out = await queue.appendWithIntents({
        record: record(tenantId, "evt-001", []),
        intents: [],
        leaseToken: "second-send",
        at: T0,
        lookup,
      });
      expect(out).toMatchObject({
        kind: "duplicate",
        backfilled: 1,
        unavailable: [
          { destination: "meta.capi.shop", reason: "destination_unavailable: removed" },
        ],
      });

      const rows = await rowsByDestination(prisma, tenantId);
      expect(rows.map((row) => [row.destination, row.status, row.deadLetterReason])).toEqual([
        [DESTINATION, "pending", null],
        ["meta.capi.shop", "dead_lettered", "destination_unavailable: removed"],
      ]);
      expect(rows[1]?.settledAt?.getTime()).toBe(T0.getTime());

      // the terminal row is never claimed; only the pending one is due
      const due = await queue.claimDue({ limit: 1_000, now: T0, leaseMs: MINUTE });
      expect(due.filter((row) => row.tenantId === tenantId).map((row) => row.destination)).toEqual([
        DESTINATION,
      ]);

      // a redelivery now is a plain duplicate: nothing created, nothing re-settled
      const again = await queue.appendWithIntents({
        record: record(tenantId, "evt-001", []),
        intents: [],
        leaseToken: "third-send",
        at: new Date(T0.getTime() + MINUTE),
        lookup,
      });
      expect(again).toMatchObject({ kind: "duplicate", backfilled: 0, unavailable: [] });
      expect(await rowsByDestination(prisma, tenantId)).toHaveLength(2);
    } finally {
      await prisma.$disconnect();
    }
  }, 30_000);

  it("an ordinary tenant-scoped session cannot read another tenant's retry rows; only the scan switch opens pending rows to discovery (A1)", async () => {
    const prisma = createTestPrismaClient(databaseUrl);
    const suffix = crypto.randomUUID();
    const a = `tenant-itest-retry-rls-a-${suffix}`;
    const b = `tenant-itest-retry-rls-b-${suffix}`;
    const table = [{ schema: "tracking", table: "delivery_retries" }] as const;
    try {
      const queue = new PrismaDeliveryRetryQueue(prisma, idGenerator);
      await seed(prisma, a, [entry(a, 1)]);
      // tenant B has one due pending row, one pending row due in the future, and one settled row (with an error text)
      await seed(prisma, b, [
        entry(b, 1),
        entry(b, 2, { nextRetryAt: new Date(T0.getTime() + 60 * MINUTE) }),
        entry(b, 3, { lastError: "status 400 secret-looking detail" }),
      ]);
      await runInTenantTransaction(prisma, b, (tx) =>
        tx.trackingDeliveryRetry.updateMany({
          where: { tenantId: b, eventId: "evt-003" },
          data: { status: "dead_lettered", settledAt: T0 },
        }),
      );

      // the test database's connection role is a superuser (RLS never applies to it), so the policies are
      // exercised under a NOBYPASSRLS role: they alone decide what an ordinary tenant-scoped session reads
      const ordinary = await runWithRlsEnforced(
        prisma,
        a,
        table,
        (tx) =>
          tx.$queryRaw<
            { tenant_id: string; event_id: string }[]
          >`SELECT tenant_id, event_id FROM "tracking"."delivery_retries"`,
      );
      expect(ordinary.map((row) => row.tenant_id)).toEqual([a]);
      const viaOrm = await runWithRlsEnforced(prisma, a, table, (tx) =>
        tx.trackingDeliveryRetry.findMany({ where: { tenantId: b } }),
      );
      expect(viaOrm).toEqual([]);
      // ... and it cannot touch them either
      const touched = await runWithRlsEnforced(prisma, a, table, (tx) =>
        tx.trackingDeliveryRetry.updateMany({ where: { tenantId: b }, data: { lastError: null } }),
      );
      expect(touched.count).toBe(0);

      // the scan switch (exactly as the discovery query sets it) opens PENDING rows only: never the settled one
      const scanned = await prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.tenant_id', ${a}, true)`;
        await tx.$executeRawUnsafe("SET LOCAL ROLE rls_probe");
        await tx.$executeRaw`SELECT set_config('app.tracking_retry_scan', 'on', true)`;
        return tx.$queryRaw<
          { tenant_id: string; event_id: string }[]
        >`SELECT tenant_id, event_id FROM "tracking"."delivery_retries" ORDER BY tenant_id, event_id`;
      });
      expect(scanned.filter((row) => row.tenant_id === b).map((row) => row.event_id)).toEqual([
        "evt-001",
        "evt-002",
      ]);

      // the switch is transaction-local: the next ordinary transaction on the pool sees nothing of B again
      const after = await runWithRlsEnforced(
        prisma,
        a,
        table,
        (tx) =>
          tx.$queryRaw<
            { tenant_id: string }[]
          >`SELECT tenant_id FROM "tracking"."delivery_retries"`,
      );
      expect(after.map((row) => row.tenant_id)).toEqual([a]);

      // discovery through the adapter still finds both tenants, and each claim stays in its own tenant's scope
      const claimed = await queue.claimDue({ limit: 1_000, now: T0, leaseMs: 10 * MINUTE });
      const mine = claimed.filter((row) => row.tenantId === a || row.tenantId === b);
      expect(mine.map((row) => `${row.tenantId === a ? "a" : "b"}:${row.eventId}`).sort()).toEqual([
        "a:evt-001",
        "b:evt-001",
      ]);
    } finally {
      await prisma.$disconnect();
    }
  }, 60_000);
});
