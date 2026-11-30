import type { IdGenerator } from "@platform/contracts";
import type { Database } from "@platform/db";
import type { DeliveryRetryEntry, EventRecord, StoredDestinationLookup } from "@platform/tracking";
import { beforeEach, describe, expect, it } from "vitest";
import { isBaseRecordConflict, PrismaDeliveryRetryQueue } from "./prisma-delivery-retry-queue";

/**
 * Statement-level guard for the Postgres adapter, runnable without a database: the claim is ONE short
 * transaction per tenant that sets the tenant scope first, takes rows with `FOR UPDATE SKIP LOCKED` and
 * writes the lease and its token, every settlement is fenced by that token, the record and its intent rows
 * are one transaction, and nothing in the adapter needs a session (`LISTEN`, advisory locks) that the
 * Supabase transaction pooler cannot keep. The behaviour against real rows — including two claimers at
 * once, fencing and the duplicate append — is `prisma-delivery-retry-queue.integration.test.ts` (needs
 * `DATABASE_URL_TEST`).
 */
beforeEach(() => {
  expect.hasAssertions();
});

const T0 = new Date("2026-11-27T10:00:00.000Z");

interface Captured {
  readonly kind: "queryRaw" | "executeRaw" | "tx-start" | "call";
  readonly sql: string;
  readonly values: readonly unknown[];
}

interface StubOptions {
  readonly dueTenants?: string[];
  readonly claimed?: Record<string, unknown>[];
  /** `create` of the base record throws this (the unique violation). */
  readonly createThrows?: unknown;
  /** The stored base row a duplicate append reads back. */
  readonly baseRow?: Record<string, unknown> | null;
  readonly existingDestinations?: string[];
  /** `updateMany` counts, in call order (default 1 each). */
  readonly updateCounts?: number[];
}

function stubDb(options: StubOptions = {}) {
  const log: Captured[] = [];
  const updateCounts = [...(options.updateCounts ?? [])];
  const sqlOf = (strings: TemplateStringsArray): string =>
    strings.join("?").replace(/\s+/g, " ").trim();
  const call = (name: string, args: unknown): void => {
    log.push({ kind: "call", sql: `${name} ${JSON.stringify(args)}`, values: [] });
  };
  const tx = {
    $executeRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      log.push({ kind: "executeRaw", sql: sqlOf(strings), values });
      return Promise.resolve(1);
    },
    $queryRaw: (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = sqlOf(strings);
      log.push({ kind: "queryRaw", sql, values });
      // the cross-tenant discovery (switch on) answers with the due tenants; a claim with its rows
      return Promise.resolve(
        sql.includes("GROUP BY tenant_id")
          ? (options.dueTenants ?? []).map((tenant_id) => ({ tenant_id }))
          : (options.claimed ?? []),
      );
    },
    trackingEventRecord: {
      create: (args: unknown) => {
        call("record.create", args);
        return options.createThrows === undefined
          ? Promise.resolve({})
          : Promise.reject(options.createThrows);
      },
      findFirst: (args: unknown) => {
        call("record.findFirst", args);
        return Promise.resolve(options.baseRow ?? null);
      },
    },
    trackingEventRevision: {
      findMany: (args: unknown) => {
        call("revision.findMany", args);
        return Promise.resolve([]);
      },
    },
    trackingDeliveryRetry: {
      findMany: (args: unknown) => {
        call("retry.findMany", args);
        return Promise.resolve(
          (options.existingDestinations ?? []).map((destination) => ({ destination })),
        );
      },
      createMany: (args: { data: unknown[] }) => {
        call("retry.createMany", args);
        return Promise.resolve({ count: args.data.length });
      },
      updateMany: (args: unknown) => {
        call("retry.updateMany", args);
        return Promise.resolve({ count: updateCounts.length > 0 ? updateCounts.shift()! : 1 });
      },
    },
  };
  const db = {
    $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => {
      log.push({ kind: "tx-start", sql: "BEGIN", values: [] });
      return fn(tx);
    },
  } as unknown as Database;
  return { db, log };
}

const ids: IdGenerator = { generate: () => "00000000-0000-4000-8000-000000000001" };
const key = { tenantId: "t-1", eventId: "evt-1", destination: "meta.capi.shop" };

function claimedRow(overrides: Record<string, unknown> = {}) {
  return {
    tenant_id: "t-1",
    event_id: "evt-1",
    destination: "ga4.mp.shop",
    platform: "ga4",
    attempts: 2,
    event_timestamp: new Date("2026-11-27T09:00:00.000Z"),
    window_expires_at: new Date("2026-11-30T09:00:00.000Z"),
    next_retry_at: new Date("2026-11-27T10:10:00.000Z"),
    last_error: "status 503",
    lease_token: "token-1",
    ...overrides,
  };
}

/** Every stored destination is still sendable (what a duplicate append sees when nothing was disconnected). */
const available: StoredDestinationLookup = (destination) => ({
  kind: "available",
  platform: destination.startsWith("ga4") ? "ga4" : "meta",
});

function intent(overrides: Partial<DeliveryRetryEntry> = {}): DeliveryRetryEntry {
  return {
    ...key,
    platform: "meta",
    attempts: 0,
    eventTimestamp: T0,
    windowExpiresAt: new Date(T0.getTime() + 3_600_000),
    nextRetryAt: new Date(T0.getTime() + 600_000),
    lastError: null,
    ...overrides,
  };
}

const record = {
  tenantId: "t-1",
  eventId: "evt-1",
  dedupId: "lead_evt-1",
  eventName: "lead",
  capturedAt: T0.toISOString(),
  envelope: {},
  consentSnapshot: {},
  identitySnapshot: {},
  hashStatus: "sha256",
  versions: {},
  stageHistory: [],
  destinationHistory: [],
  state: "processing",
  updatedAt: T0.toISOString(),
} as unknown as EventRecord;

describe("PrismaDeliveryRetryQueue statements (P1-D2)", () => {
  it("claims per tenant in one short transaction: tenant scope first, SKIP LOCKED, lease and token written", async () => {
    const row = claimedRow();
    const { db, log } = stubDb({ dueTenants: ["t-1"], claimed: [row] });
    const queue = new PrismaDeliveryRetryQueue(db, ids, () => "token-1");

    const claimed = await queue.claimDue({ limit: 10, now: T0, leaseMs: 600_000 });

    expect(claimed).toEqual([
      {
        tenantId: "t-1",
        eventId: "evt-1",
        destination: "ga4.mp.shop",
        platform: "ga4",
        attempts: 2,
        eventTimestamp: row.event_timestamp,
        windowExpiresAt: row.window_expires_at,
        nextRetryAt: row.next_retry_at,
        lastError: "status 503",
        leaseToken: "token-1",
      },
    ]);

    const kinds = log.map((entry) => entry.kind);
    // due-tenant scan (own transaction, scan switch on) → BEGIN → set_config(tenant) → claim
    expect(kinds).toEqual([
      "tx-start",
      "executeRaw",
      "queryRaw",
      "tx-start",
      "executeRaw",
      "queryRaw",
    ]);
    expect(log[1]?.sql).toContain("set_config('app.tracking_retry_scan', 'on', true)");
    expect(log[2]?.sql).toContain('FROM "tracking"."delivery_retries"');
    expect(log[2]?.sql).toContain("GROUP BY tenant_id");
    expect(log[4]?.sql).toContain("set_config('app.tenant_id'");
    expect(log[4]?.values).toEqual(["t-1"]);
    const claim = log[5]?.sql ?? "";
    expect(claim).toContain("FOR UPDATE SKIP LOCKED");
    expect(claim).toContain("SET next_retry_at =");
    expect(claim).toContain("lease_token =");
    expect(claim).toContain("d.tenant_id = ?");
    expect(claim).toContain("d.status = 'pending'");
    expect(claim).toContain("RETURNING");
    expect(claim).toContain("r.lease_token");
    // the lease is the claim time + leaseMs, the due test is the claim time, the token is the claim's own
    expect(log[5]?.values).toContain("2026-11-27T10:10:00.000Z");
    expect(log[5]?.values).toContain("2026-11-27T10:00:00.000Z");
    expect(log[5]?.values).toContain("t-1");
    expect(log[5]?.values).toContain("token-1");
    expect(log[5]?.values).toContain(10);
  });

  it("the cross-tenant discovery runs only inside a transaction that sets the scan switch first (A1)", async () => {
    const { db, log } = stubDb({ dueTenants: ["t-1"] });
    const queue = new PrismaDeliveryRetryQueue(db, ids);
    await queue.claimDue({ limit: 10, now: T0, leaseMs: 600_000 });
    const discovery = log.findIndex(
      (entry) => entry.kind === "queryRaw" && entry.sql.includes("GROUP BY tenant_id"),
    );
    expect(discovery).toBeGreaterThan(1);
    expect(log[discovery - 2]?.kind).toBe("tx-start");
    expect(log[discovery - 1]?.sql).toContain("set_config('app.tracking_retry_scan', 'on', true)");
    // transaction-local (third argument true), and never set outside a transaction or for a claim/write
    for (const entry of log) {
      if (entry.sql.includes("app.tracking_retry_scan")) {
        expect(entry.sql).toContain("'on', true)");
        expect(entry).toBe(log[discovery - 1]);
      }
    }
    // the discovery selects tenant ids and nothing else
    expect(log[discovery]?.sql).toMatch(/^SELECT tenant_id FROM/);
  });

  it("each tenant's claim gets its own random token", async () => {
    const tokens = ["a", "b"];
    const { db, log } = stubDb({ dueTenants: ["t-1", "t-2"] });
    const queue = new PrismaDeliveryRetryQueue(db, ids, () => tokens.shift() ?? "x");
    await queue.claimDue({ limit: 10, now: T0, leaseMs: 1_000 });
    const claims = log.filter(
      (entry) => entry.kind === "queryRaw" && entry.sql.includes("SKIP LOCKED"),
    );
    expect(claims.map((entry) => entry.values.includes("a") || entry.values.includes("b"))).toEqual(
      [true, true],
    );
    expect(claims[0]?.values).not.toContain("b");
    expect(claims[1]?.values).not.toContain("a");
  });

  it("never reaches for session state the transaction pooler cannot keep", async () => {
    const { db, log } = stubDb({ dueTenants: ["t-1", "t-2"] });
    const queue = new PrismaDeliveryRetryQueue(db, ids);
    await queue.claimDue({ limit: 10, now: T0, leaseMs: 1_000 });
    await queue.appendWithIntents({
      record,
      intents: [intent()],
      leaseToken: "tok",
      at: T0,
      lookup: available,
    });
    await queue.markDelivered(key, "tok", T0);
    await queue.release([{ ...intent(), leaseToken: "tok" }], T0);
    const all = log.map((entry) => entry.sql).join("\n");
    expect(all).not.toMatch(/LISTEN|NOTIFY|advisory|pg_try|DECLARE|CURSOR|SET SESSION/i);
  });

  it("stops claiming tenants once the limit is met", async () => {
    const { db, log } = stubDb({
      dueTenants: ["t-1", "t-2", "t-3"],
      claimed: [claimedRow({ event_id: "a" }), claimedRow({ event_id: "b" })],
    });
    const queue = new PrismaDeliveryRetryQueue(db, ids);
    const claimed = await queue.claimDue({ limit: 2, now: T0, leaseMs: 1_000 });
    expect(claimed).toHaveLength(2);
    // one discovery transaction + ONE claim transaction: the other two due tenants are left for the next pass
    expect(log.filter((entry) => entry.sql.includes("SKIP LOCKED"))).toHaveLength(1);
    expect(log.filter((entry) => entry.kind === "tx-start")).toHaveLength(2);
  });
});

describe("the record and its intent rows are one transaction (B1)", () => {
  it("writes the base row, then every intent row under the first send's token, in the tenant's own scope", async () => {
    const { db, log } = stubDb();
    const queue = new PrismaDeliveryRetryQueue(db, ids);
    const out = await queue.appendWithIntents({
      record,
      intents: [intent(), intent({ destination: "ga4.mp.shop", platform: "ga4" })],
      leaseToken: "first-send",
      at: T0,
      lookup: available,
    });

    expect(out).toEqual({ kind: "appended" });
    // ONE transaction: one BEGIN, tenant scope first, then the record, then the rows
    expect(log.filter((entry) => entry.kind === "tx-start")).toHaveLength(1);
    expect(log[1]?.sql).toContain("set_config('app.tenant_id'");
    const calls = log
      .filter((entry) => entry.kind === "call")
      .map((entry) => entry.sql.split(" ")[0]);
    expect(calls).toEqual(["record.create", "retry.createMany"]);
    const createMany = log.find((entry) => entry.sql.startsWith("retry.createMany"))?.sql ?? "";
    expect(createMany).toContain('"skipDuplicates":true');
    expect(createMany).toContain('"status":"pending"');
    expect(createMany).toContain('"attempts":0');
    expect(createMany.match(/"leaseToken":"first-send"/g)).toHaveLength(2);
    // nothing but ids/counters/timestamps in the queue rows
    expect(createMany).not.toMatch(/payload|identity|email|phone/i);
  });

  it("a record with no routed destination still appends, with no row write", async () => {
    const { db, log } = stubDb();
    const queue = new PrismaDeliveryRetryQueue(db, ids);
    await queue.appendWithIntents({
      record,
      intents: [],
      leaseToken: "t",
      at: T0,
      lookup: available,
    });
    expect(log.some((entry) => entry.sql.startsWith("retry.createMany"))).toBe(false);
  });

  it("the base record's unique violation resumes: reads the stored record and backfills only the missing rows", async () => {
    const conflict = Object.assign(new Error("unique"), {
      code: "P2002",
      meta: { target: ["tenant_id", "event_id"] },
    });
    const { db, log } = stubDb({
      createThrows: conflict,
      baseRow: {
        ...record,
        capturedAt: T0,
        consent: {},
        identity: {},
        attribution: null,
        identityConfidence: null,
        destinationHistory: [
          { destination: "meta.capi.shop", status: "pending", attempts: [], renderedPayload: {} },
          { destination: "ga4.mp.shop", status: "delivered", attempts: [], renderedPayload: {} },
        ],
      },
      existingDestinations: [],
    });
    const queue = new PrismaDeliveryRetryQueue(db, ids);
    const out = await queue.appendWithIntents({
      record,
      intents: [intent(), intent({ destination: "ga4.mp.shop", platform: "ga4" })],
      leaseToken: "second-send",
      at: T0,
      lookup: available,
    });

    expect(out).toMatchObject({ kind: "duplicate", backfilled: 1, unavailable: [] });
    const createMany =
      log.filter((entry) => entry.sql.startsWith("retry.createMany")).pop()?.sql ?? "";
    // only the destination with no settled outcome; held by nobody; due now
    expect(createMany).toContain("meta.capi.shop");
    expect(createMany).not.toContain("ga4.mp.shop");
    expect(createMany).toContain('"leaseToken":null');
    expect(createMany).toContain(`"nextRetryAt":"${T0.toISOString()}"`);
    // the stored record is only READ: nothing is written to it
    expect(log.filter((entry) => entry.sql.startsWith("record.create"))).toHaveLength(1);
  });

  const conflict = Object.assign(new Error("unique"), {
    code: "P2002",
    meta: { target: ["tenant_id", "event_id"] },
  });
  const storedBase = (destinations: Array<[string, string]>) => ({
    ...record,
    capturedAt: T0,
    consent: {},
    identity: {},
    attribution: null,
    identityConfidence: null,
    destinationHistory: destinations.map(([destination, status]) => ({
      destination,
      status,
      attempts: [],
      renderedPayload: {},
    })),
  });

  it("a duplicate enumerates the STORED destinations: one today's routing dropped still gets its row (Q4)", async () => {
    const { db, log } = stubDb({
      createThrows: conflict,
      baseRow: storedBase([
        ["meta.capi.shop", "pending"],
        ["ga4.mp.shop", "pending"],
      ]),
      existingDestinations: [],
    });
    const out = await new PrismaDeliveryRetryQueue(db, ids).appendWithIntents({
      record,
      // routing now reaches GA4 only
      intents: [intent({ destination: "ga4.mp.shop", platform: "ga4" })],
      leaseToken: "second-send",
      at: T0,
      lookup: available,
    });
    expect(out).toMatchObject({ kind: "duplicate", backfilled: 2, unavailable: [] });
    const createMany =
      log.filter((entry) => entry.sql.startsWith("retry.createMany")).pop()?.sql ?? "";
    expect(createMany).toContain("meta.capi.shop");
    expect(createMany).toContain("ga4.mp.shop");
    expect(createMany).toContain('"status":"pending"');
    expect(createMany).toContain('"leaseToken":null');
  });

  it("a stored destination that can no longer be sent to gets a terminal dead-lettered row with its reason (Q4)", async () => {
    const { db, log } = stubDb({
      createThrows: conflict,
      baseRow: storedBase([
        ["meta.capi.shop", "pending"],
        ["ga4.mp.shop", "retrying"],
      ]),
      existingDestinations: [],
    });
    const lookup: StoredDestinationLookup = (destination) =>
      destination === "meta.capi.shop"
        ? { kind: "unavailable", reason: "destination_unavailable: removed" }
        : { kind: "available", platform: "ga4" };
    const out = await new PrismaDeliveryRetryQueue(db, ids).appendWithIntents({
      record,
      intents: [],
      leaseToken: "second-send",
      at: T0,
      lookup,
    });
    expect(out).toMatchObject({
      kind: "duplicate",
      backfilled: 1,
      unavailable: [{ destination: "meta.capi.shop", reason: "destination_unavailable: removed" }],
    });
    const writes = log.filter((entry) => entry.sql.startsWith("retry.createMany"));
    expect(writes).toHaveLength(2);
    expect(writes[0]?.sql).toContain("ga4.mp.shop");
    expect(writes[0]?.sql).toContain('"status":"pending"');
    expect(writes[1]?.sql).toContain("meta.capi.shop");
    expect(writes[1]?.sql).toContain('"status":"dead_lettered"');
    expect(writes[1]?.sql).toContain('"deadLetterReason":"destination_unavailable: removed"');
    expect(writes[1]?.sql).toContain(`"settledAt":"${T0.toISOString()}"`);
    // both land in the ONE transaction that read the record
    expect(log.filter((entry) => entry.kind === "tx-start")).toHaveLength(2);
  });

  it("any other failure is thrown, never read as 'already recorded'", async () => {
    const other = Object.assign(new Error("unique"), {
      code: "P2002",
      meta: { target: ["id"] },
    });
    const { db } = stubDb({ createThrows: other });
    const queue = new PrismaDeliveryRetryQueue(db, ids);
    await expect(
      queue.appendWithIntents({
        record,
        intents: [intent()],
        leaseToken: "t",
        at: T0,
        lookup: available,
      }),
    ).rejects.toBe(other);

    const timeout = new Error("Transaction API error: timeout");
    const second = stubDb({ createThrows: timeout });
    await expect(
      new PrismaDeliveryRetryQueue(second.db, ids).appendWithIntents({
        record,
        intents: [intent()],
        leaseToken: "t",
        at: T0,
        lookup: available,
      }),
    ).rejects.toBe(timeout);
  });
});

describe("isBaseRecordConflict recognises only the base (tenant, event) key", () => {
  const p2002 = (target: unknown) => ({ code: "P2002", meta: { target } });

  it.each([
    [["tenant_id", "event_id"]],
    [["tenantId", "eventId"]],
    ["tracking_event_records_tenant_id_event_id_key"],
    [["tracking_event_records_tenant_id_event_id_key"]],
  ])("accepts %j", (target) => {
    expect(isBaseRecordConflict(p2002(target))).toBe(true);
  });

  it.each([
    [["id"]],
    [["tenant_id", "destination"]],
    ["delivery_retries_tenant_id_event_id_destination_key"],
    [["event_id"]],
    [undefined],
  ])("rejects %j", (target) => {
    expect(isBaseRecordConflict(p2002(target))).toBe(false);
  });

  it("rejects a different error code and non-errors", () => {
    expect(
      isBaseRecordConflict({ code: "P2034", meta: { target: ["tenant_id", "event_id"] } }),
    ).toBe(false);
    expect(isBaseRecordConflict(null)).toBe(false);
    expect(isBaseRecordConflict("P2002")).toBe(false);
    expect(isBaseRecordConflict(new Error("boom"))).toBe(false);
  });
});

describe("settlement is fenced by the lease token (B4)", () => {
  it("settles only a row that is still pending AND still holds the token, scoped by tenant, event and destination", async () => {
    const { db, log } = stubDb();
    const queue = new PrismaDeliveryRetryQueue(db, ids);
    await queue.markDelivered(key, "mine", T0);
    await queue.markDeadLettered(key, "mine", "window_expired", T0);
    await queue.reschedule(
      key,
      "mine",
      { attempts: 3, nextRetryAt: T0, lastError: "status 503" },
      T0,
    );
    const updates = log
      .filter((entry) => entry.sql.startsWith("retry.updateMany"))
      .map((e) => e.sql);
    expect(updates).toHaveLength(3);
    for (const update of updates) {
      expect(update).toContain('"tenantId":"t-1"');
      expect(update).toContain('"eventId":"evt-1"');
      expect(update).toContain('"destination":"meta.capi.shop"');
      expect(update).toContain('"status":"pending"');
      expect(update).toContain('"leaseToken":"mine"');
    }
    expect(updates[1]).toContain('"deadLetterReason":"window_expired"');
  });

  it("clears the token when it settles or reschedules, so the old holder is fenced out for good", async () => {
    const { db, log } = stubDb();
    const queue = new PrismaDeliveryRetryQueue(db, ids);
    await queue.reschedule(key, "mine", { attempts: 2, nextRetryAt: T0, lastError: null }, T0);
    const update = log.find((entry) => entry.sql.startsWith("retry.updateMany"))?.sql ?? "";
    // the `data` part sets the token to null (the `where` part names it)
    expect(update).toMatch(/"data":\{[^}]*"leaseToken":null/);
  });

  it("reports whether the write applied: false when another worker holds the row now", async () => {
    const { db } = stubDb({ updateCounts: [1, 0, 0, 1] });
    const queue = new PrismaDeliveryRetryQueue(db, ids);
    expect(await queue.markDelivered(key, "mine", T0)).toBe(true);
    expect(await queue.markDelivered(key, "stale", T0)).toBe(false);
    expect(await queue.markDeadLettered(key, "stale", "x", T0)).toBe(false);
    expect(
      await queue.reschedule(key, "mine", { attempts: 1, nextRetryAt: T0, lastError: null }, T0),
    ).toBe(true);
  });

  it("releases unreached claims due now, only where the claim's own token still holds", async () => {
    const { db, log } = stubDb();
    const queue = new PrismaDeliveryRetryQueue(db, ids);
    await queue.release(
      [
        { ...intent(), leaseToken: "claim-a" },
        { ...intent({ eventId: "evt-2" }), leaseToken: "claim-a" },
        { ...intent({ tenantId: "t-2" }), leaseToken: "claim-b" },
      ],
      T0,
    );
    // one transaction per tenant, each claim its own fenced update
    expect(log.filter((entry) => entry.kind === "tx-start")).toHaveLength(2);
    const updates = log
      .filter((entry) => entry.sql.startsWith("retry.updateMany"))
      .map((e) => e.sql);
    expect(updates).toHaveLength(3);
    expect(updates[0]).toContain('"leaseToken":"claim-a"');
    expect(updates[0]).toContain('"status":"pending"');
    expect(updates[0]).toContain(`"nextRetryAt":"${T0.toISOString()}"`);
    expect(updates[2]).toContain('"tenantId":"t-2"');
    expect(updates[2]).toContain('"leaseToken":"claim-b"');
  });
});
