/**
 * Review finding B1 (BLOCKING): a record that exists is not a delivery that happened.
 *
 * The event record and one durable intent row per routed destination are written together; the first, in-process
 * send settles its own rows; whatever a crash or an error leaves undone is a due row the sweeper resumes; and a
 * redelivered message that finds the record already there acknowledges ONLY after that is true — it never resends
 * and never treats the record as completion. Each test below injects a failure at one exact point of the first
 * attempt — after the append, before the send, between destinations, after the vendor accepted, on a blip of the
 * idempotency store — then redelivers and sweeps, and counts what the vendor actually received.
 *
 * Also B2 (a credential store that cannot be read is transient, an absent credential is permanent).
 */

import { beforeEach, describe, expect, it } from "vitest";

import type { DestinationStatePort } from "./delivery-runtime";
import { receiveAndDeliver } from "./delivery-runtime";
import {
  envelope,
  EVENT_ID,
  FAIL_503,
  GA4,
  HOUR,
  META,
  MINUTE,
  T0,
  world,
  type World,
} from "./testing/retry-world";

beforeEach(() => {
  expect.hasAssertions();
});

/** A destination-state port that "kills the process" on its n-th read — i.e. at a precise point of the loop. */
function dyingAt(w: World, call: number): DestinationStatePort {
  let reads = 0;
  return {
    get: (destination, nowMs) => {
      reads += 1;
      if (reads === call) throw new Error("process died");
      return w.ingestDeps.destinationState.get(destination, nowMs);
    },
    set: (key, state) => w.ingestDeps.destinationState.set(key, state),
  };
}

const urlsOf = (w: World): string[] => w.calls.map((call) => call.url).sort();

describe("the record and its intent rows are one write (B1)", () => {
  it("a first send that delivers ends every row it wrote", async () => {
    const w = world([META, GA4]);
    const out = await w.ingest();

    expect(out.duplicate).toBeUndefined();
    expect(w.calls).toHaveLength(2);
    expect([...w.queue.rows.values()].map((row) => [row.destination, row.status])).toEqual([
      [META.key, "delivered"],
      [GA4.key, "delivered"],
    ]);
    expect([...w.queue.rows.values()].every((row) => row.leaseToken === null)).toBe(true);
  });

  it("writes the rows with attempts 0, the vendor window and the first send's lease, before any vendor call", async () => {
    const w = world([GA4]);
    let rowsWhenSending = -1;
    w.hooks.beforeSend = () => {
      rowsWhenSending = w.queue.rows.size;
      expect(w.queue.only()).toMatchObject({
        status: "pending",
        attempts: 0,
        platform: "ga4",
        lastError: null,
      });
      expect(w.queue.only().leaseToken).toEqual(expect.any(String));
      expect(w.queue.only().nextRetryAt.getTime()).toBe(T0 + 10 * MINUTE);
      expect(w.queue.only().windowExpiresAt.getTime()).toBe(1764000000123 + 72 * HOUR);
      return Promise.resolve();
    };
    await w.ingest();
    expect(rowsWhenSending).toBe(1);
  });

  it("either both exist or neither does: an unreachable queue sends nothing", async () => {
    const w = world([META]);
    w.queue.failAppend = true;
    await expect(w.ingest()).rejects.toThrow("queue down");
    expect(w.calls).toEqual([]);
    expect(w.store.size).toBe(0);
  });
});

describe("a crash or error anywhere after the append loses nothing (B1)", () => {
  it("dying after the append, before the first send: the redelivery acknowledges, the sweeper sends each destination once", async () => {
    const w = world([META, GA4]);
    await expect(w.ingest(envelope(), { destinationState: dyingAt(w, 1) })).rejects.toThrow(
      "process died",
    );
    expect(w.calls).toEqual([]);
    expect(w.store.size).toBe(1);
    expect(w.queue.rows.size).toBe(2);

    // the broker redelivers: the record exists, so nothing is appended, nothing is sent, and it is acknowledged
    const again = await w.ingest();
    expect(again.duplicate).toEqual({ backfilled: 0 });
    expect(again.results).toEqual([]);
    expect(w.calls).toEqual([]);

    // while the first send's lease holds, the sweeper leaves the rows alone
    w.setNow(T0 + 5 * MINUTE);
    expect(await w.sweep()).toMatchObject({ claimed: 0 });

    w.setNow(T0 + 11 * MINUTE);
    const report = await w.sweep();
    expect(report).toMatchObject({ claimed: 2, delivered: 2, errored: 0 });
    expect(urlsOf(w)).toEqual([GA4.endpoint.url, META.endpoint.url].sort().map(withToken));
    expect([...w.queue.rows.values()].map((row) => row.status)).toEqual(["delivered", "delivered"]);
    expect([...w.store.values()][0]?.state).toBe("delivered");
  });

  it("failing between destinations: the first stays delivered, only the second is resumed", async () => {
    const w = world([META, GA4]);
    await expect(w.ingest(envelope(), { destinationState: dyingAt(w, 2) })).rejects.toThrow(
      "process died",
    );
    expect(w.calls).toHaveLength(1); // META went out and was settled
    expect(
      w.queue.rowOf({ tenantId: "t-1", eventId: EVENT_ID, destination: META.key }),
    ).toMatchObject({ status: "delivered" });
    expect(
      w.queue.rowOf({ tenantId: "t-1", eventId: EVENT_ID, destination: GA4.key }),
    ).toMatchObject({ status: "pending" });

    expect((await w.ingest()).duplicate).toEqual({ backfilled: 0 });
    expect(w.calls).toHaveLength(1);

    w.setNow(T0 + 11 * MINUTE);
    expect(await w.sweep()).toMatchObject({ claimed: 1, delivered: 1 });
    // each destination received the event exactly once in total
    expect(w.calls).toHaveLength(2);
    expect(new Set(urlsOf(w)).size).toBe(2);
  });

  it("an error from one destination's send does not abandon the later destinations", async () => {
    const w = world([META, GA4]);
    w.processedFailsOnce.value = true; // the inbox database blips on META's idempotency check
    const out = await w.ingest();

    // GA4 still went out in-process; META is retrying, due at the first slot — not ten minutes away
    expect(urlsOf(w)).toEqual([GA4.endpoint.url].map(withToken));
    expect(out.record.destinationHistory.find((e) => e.destination === META.key)?.status).toBe(
      "retrying",
    );
    expect(
      w.queue.rowOf({ tenantId: "t-1", eventId: EVENT_ID, destination: META.key }),
    ).toMatchObject({ status: "pending", attempts: 1, leaseToken: null });
    expect(
      w.queue
        .rowOf({ tenantId: "t-1", eventId: EVENT_ID, destination: META.key })
        ?.nextRetryAt.getTime(),
    ).toBe(T0 + MINUTE);

    w.setNow(T0 + 2 * MINUTE);
    expect(await w.sweep()).toMatchObject({ claimed: 1, delivered: 1 });
    expect(urlsOf(w)).toEqual([GA4.endpoint.url, META.endpoint.url].map(withToken).sort());
  });

  it("dying after the vendor accepted, before the row was settled: one more send of the SAME event, same bytes", async () => {
    const w = world([META]);
    w.queue.failOnce.add("markDelivered"); // the process "died" between the vendor's 200 and the settlement
    await w.ingest();
    expect(w.calls).toHaveLength(1);
    expect(w.queue.only()).toMatchObject({ status: "pending" });

    expect((await w.ingest()).duplicate).toEqual({ backfilled: 0 });
    expect(w.calls).toHaveLength(1);

    w.setNow(T0 + 11 * MINUTE);
    expect(await w.sweep()).toMatchObject({ claimed: 1, delivered: 1 });
    expect(w.calls).toHaveLength(2);
    // the vendor deduplicates on this id, so the repeat is harmless — and it IS the same event
    expect(w.calls[1]?.body.data?.[0]?.event_id).toBe(w.calls[0]?.body.data?.[0]?.event_id);
    expect(JSON.stringify(w.calls[1]?.body)).toBe(JSON.stringify(w.calls[0]?.body));
    expect(w.queue.only().status).toBe("delivered");
  });

  it("a rejected 400 settles its own row dead-lettered; a redelivery neither resends nor revives it", async () => {
    const w = world([META]);
    w.replies.push({ status: 400 });
    await w.ingest();
    expect(w.queue.only()).toMatchObject({ status: "dead_lettered" });

    expect((await w.ingest()).duplicate).toEqual({ backfilled: 0 });
    w.setNow(T0 + 11 * MINUTE);
    expect(await w.sweep()).toMatchObject({ claimed: 0 });
    expect(w.calls).toHaveLength(1);
  });
});

describe("a record from before intent rows existed is resumed, never acknowledged as done (B1)", () => {
  /** What the previous release left behind: the record, appended, and nothing else. */
  async function legacyCrashedAfterAppend(w: World): Promise<void> {
    const { retryQueue: _queue, ...withoutQueue } = w.ingestDeps;
    void _queue;
    await expect(
      receiveAndDeliver(
        { ...withoutQueue, destinationState: dyingAt(w, 1) },
        { envelope: envelope(), routing: w.routing },
      ),
    ).rejects.toThrow("process died");
    expect(w.store.size).toBe(1);
    expect(w.queue.rows.size).toBe(0);
  }

  it("creates the missing rows for destinations with no settled outcome, due at once", async () => {
    const w = world([META, GA4]);
    await legacyCrashedAfterAppend(w);

    const out = await w.ingest();
    expect(out.duplicate).toEqual({ backfilled: 2 });
    expect(w.calls).toEqual([]);
    expect(
      [...w.queue.rows.values()].map((row) => [row.status, row.attempts, row.leaseToken]),
    ).toEqual([
      ["pending", 0, null],
      ["pending", 0, null],
    ]);

    // due now, held by nobody: the next pass takes them
    expect(await w.sweep()).toMatchObject({ claimed: 2, delivered: 2 });
    expect(w.calls).toHaveLength(2);
  });

  it("leaves a destination the record shows settled alone", async () => {
    const w = world([META]);
    const { retryQueue: _queue, ...withoutQueue } = w.ingestDeps;
    void _queue;
    await receiveAndDeliver(withoutQueue, { envelope: envelope(), routing: w.routing });
    expect([...w.store.values()][0]?.destinationHistory[0]?.status).toBe("delivered");
    expect(w.calls).toHaveLength(1);

    const out = await w.ingest();
    expect(out.duplicate).toEqual({ backfilled: 0 });
    expect(w.queue.rows.size).toBe(0);
    expect(w.calls).toHaveLength(1);
  });

  it("does not invent a row for a destination the record never rendered", async () => {
    const w = world([META]);
    await legacyCrashedAfterAppend(w);
    // the registry gained GA4 since: the stored record holds no payload for it
    const wider = world([META, GA4]);
    wider.store.set(`t-1|${EVENT_ID}`, [...w.store.values()][0]!);
    const out = await wider.ingest();
    expect(out.duplicate).toEqual({ backfilled: 1 });
    expect([...wider.queue.rows.values()].map((row) => row.destination)).toEqual([META.key]);
  });
});

/**
 * Re-review Q4: the stored record, not today's routing, says which destinations are unfinished. Each case below
 * starts from the same pre-intent state (two destinations rendered and recorded, nothing else), then redelivers
 * the event while the routing and the registry have moved on.
 */
describe("a duplicate append resumes EVERY stored unfinished destination, whatever the routing says now (Q4)", () => {
  async function legacyTwoDestinations(w: World): Promise<void> {
    const { retryQueue: _queue, ...withoutQueue } = w.ingestDeps;
    void _queue;
    await expect(
      receiveAndDeliver(
        { ...withoutQueue, destinationState: dyingAt(w, 1) },
        { envelope: envelope(), routing: w.routing },
      ),
    ).rejects.toThrow("process died");
    expect(w.store.size).toBe(1);
    expect(w.queue.rows.size).toBe(0);
  }

  /** Redelivery after the routing narrowed to GA4 only. */
  const onlyGa4 = (w: World, deps: Parameters<World["ingest"]>[1] = {}) =>
    receiveAndDeliver(
      { ...w.ingestDeps, ...deps },
      { envelope: envelope(), routing: { ...w.routing, routed: [{ destination: GA4 }] } },
    );

  it("enabled but no longer routed: both stored destinations get rows and the sweep delivers both", async () => {
    const w = world([META, GA4]);
    await legacyTwoDestinations(w);

    const out = await onlyGa4(w);
    expect(out.duplicate).toEqual({ backfilled: 2 });
    expect(w.calls).toEqual([]);
    expect(
      [...w.queue.rows.values()].map((row) => [row.destination, row.status, row.leaseToken]),
    ).toEqual([
      [META.key, "pending", null],
      [GA4.key, "pending", null],
    ]);

    expect(await w.sweep()).toMatchObject({ claimed: 2, delivered: 2, errored: 0 });
    expect(urlsOf(w)).toEqual([GA4.endpoint.url, META.endpoint.url].map(withToken).sort());
    expect(
      [...w.store.values()][0]?.destinationHistory.map((entry) => [
        entry.destination,
        entry.status,
      ]),
    ).toEqual([
      [META.key, "delivered"],
      [GA4.key, "delivered"],
    ]);
  });

  it("builds the row from the stored record: event time and the vendor window of that destination", async () => {
    const w = world([META, GA4]);
    await legacyTwoDestinations(w);
    await onlyGa4(w);

    const meta = w.queue.rowOf({ tenantId: "t-1", eventId: EVENT_ID, destination: META.key });
    const ga4 = w.queue.rowOf({ tenantId: "t-1", eventId: EVENT_ID, destination: GA4.key });
    expect(meta?.platform).toBe("meta");
    expect(meta!.windowExpiresAt.getTime() - meta!.eventTimestamp.getTime()).toBe(
      7 * 24 * HOUR - HOUR,
    );
    expect(ga4!.windowExpiresAt.getTime() - ga4!.eventTimestamp.getTime()).toBe(72 * HOUR);
    expect(meta!.nextRetryAt.getTime()).toBe(T0);
  });

  it("removed from the registry: its work is settled as unavailable, explicitly and durably, nothing left pending", async () => {
    const w = world([META, GA4]);
    await legacyTwoDestinations(w);

    // the merchant disconnected Meta: the registry no longer knows it, and routing no longer reaches it
    const registry = { resolve: (key: string) => (key === GA4.key ? GA4 : null) };
    const out = await onlyGa4(w, { destinations: registry });
    expect(out.duplicate).toEqual({ backfilled: 1, settledUnavailable: 1 });
    expect(w.calls).toEqual([]);

    const meta = w.queue.rowOf({ tenantId: "t-1", eventId: EVENT_ID, destination: META.key });
    expect(meta).toMatchObject({
      status: "dead_lettered",
      reason: "destination_unavailable: removed",
      leaseToken: null,
    });
    expect(
      w.queue.rowOf({ tenantId: "t-1", eventId: EVENT_ID, destination: GA4.key }),
    ).toMatchObject({
      status: "pending",
    });
    // the record says so too, instead of showing Meta pending forever
    expect(
      out.record.destinationHistory.find((entry) => entry.destination === META.key)?.status,
    ).toBe("dead_lettered");
    expect(
      [...w.store.values()][0]?.destinationHistory.find((entry) => entry.destination === META.key)
        ?.status,
    ).toBe("dead_lettered");

    // only GA4 is ever sent; Meta is never claimed again
    expect(await w.sweep()).toMatchObject({ claimed: 1, delivered: 1 });
    expect(urlsOf(w)).toEqual([GA4.endpoint.url].map(withToken));
    expect([...w.queue.rows.values()].filter((row) => row.status === "pending")).toEqual([]);
  });

  it("disabled in the registry: the same explicit terminal outcome, with its own reason", async () => {
    const w = world([META, GA4]);
    await legacyTwoDestinations(w);

    const registry = {
      resolve: (key: string) => (key === META.key ? { ...META, enabled: false } : GA4),
    };
    const out = await onlyGa4(w, { destinations: registry });
    expect(out.duplicate).toEqual({ backfilled: 1, settledUnavailable: 1 });
    expect(
      w.queue.rowOf({ tenantId: "t-1", eventId: EVENT_ID, destination: META.key }),
    ).toMatchObject({ status: "dead_lettered", reason: "destination_unavailable: disabled" });
    expect(await w.sweep()).toMatchObject({ claimed: 1 });
    expect(urlsOf(w)).toEqual([GA4.endpoint.url].map(withToken));
  });

  it("a redelivery after that is a plain duplicate: no second row, no second settlement", async () => {
    const w = world([META, GA4]);
    await legacyTwoDestinations(w);
    const registry = { resolve: (key: string) => (key === GA4.key ? GA4 : null) };
    await onlyGa4(w, { destinations: registry });
    const before = JSON.stringify([...w.queue.rows.values()]);

    const again = await onlyGa4(w, { destinations: registry });
    expect(again.duplicate).toEqual({ backfilled: 0 });
    expect(JSON.stringify([...w.queue.rows.values()])).toBe(before);
  });

  it("an unfinished destination that already has a row is left exactly as it is", async () => {
    const w = world([META, GA4]);
    await legacyTwoDestinations(w);
    w.queue.rows.set(`t-1|${EVENT_ID}|${META.key}`, {
      tenantId: "t-1",
      eventId: EVENT_ID,
      destination: META.key,
      platform: "meta",
      attempts: 3,
      eventTimestamp: new Date(T0 - 1_000),
      windowExpiresAt: new Date(T0 + HOUR),
      nextRetryAt: new Date(T0 + 5 * MINUTE),
      lastError: "http 503",
      status: "pending",
      reason: null,
      leaseToken: null,
    });
    const out = await onlyGa4(w);
    expect(out.duplicate).toEqual({ backfilled: 1 });
    expect(
      w.queue.rowOf({ tenantId: "t-1", eventId: EVENT_ID, destination: META.key }),
    ).toMatchObject({ attempts: 3, lastError: "http 503", nextRetryAt: new Date(T0 + 5 * MINUTE) });
  });

  it("a genuinely new event with no connections keeps its zero-setup behaviour: recorded, no rows, nothing sent", async () => {
    const w = world([]);
    const out = await w.ingest();
    expect(out.duplicate).toBeUndefined();
    expect(w.store.size).toBe(1);
    expect(w.queue.rows.size).toBe(0);
    expect(w.calls).toEqual([]);
    // and its redelivery is a clean duplicate with nothing to resume
    expect((await w.ingest()).duplicate).toEqual({ backfilled: 0 });
    expect(w.queue.rows.size).toBe(0);
  });
});

describe("a credential store that cannot be read is transient; an absent credential is permanent (B2)", () => {
  const unreadable = (): Promise<string | null> =>
    Promise.reject(new Error("connect ETIMEDOUT postgres://user:hunter2@db/secrets"));

  it("initial send: a lookup that throws parks the delivery, the sweeper delivers it once the store answers", async () => {
    let failures = 1;
    const w = world([META], {
      maxAttempts: 1,
      credential: () => (failures-- > 0 ? unreadable() : Promise.resolve("s3cret-token")),
    });
    const out = await w.ingest();

    expect(w.deadLetters).toEqual([]);
    expect(w.calls).toEqual([]); // nothing went out unauthenticated
    expect(out.record.destinationHistory[0]?.status).toBe("retrying");
    const row = w.queue.only();
    expect(row).toMatchObject({
      status: "pending",
      attempts: 1,
      lastError: "credential lookup unavailable",
    });
    expect(JSON.stringify([row, out.record.destinationHistory])).not.toContain("hunter2");

    w.setNow(T0 + 2 * MINUTE);
    expect(await w.sweep()).toMatchObject({ claimed: 1, delivered: 1 });
    expect(w.calls).toHaveLength(1);
    expect(w.queue.only().status).toBe("delivered");
  });

  it("sweeper: a lookup that throws reschedules the round without a vendor call, and the next round delivers", async () => {
    let failures = 0;
    const w = world([META], {
      credential: () => (failures-- > 0 ? unreadable() : Promise.resolve("s3cret-token")),
    });
    w.replies.push(FAIL_503, FAIL_503);
    await w.ingest(); // parked on a vendor 503
    w.calls.length = 0;

    failures = 1;
    w.setNow(T0 + 2 * MINUTE);
    expect(await w.sweep()).toMatchObject({ claimed: 1, rescheduled: 1, deadLettered: 0 });
    expect(w.calls).toEqual([]);
    const row = w.queue.only();
    expect(row).toMatchObject({
      status: "pending",
      attempts: 2,
      lastError: "credential lookup unavailable",
    });
    expect(JSON.stringify(row)).not.toContain("hunter2");

    w.setNow(row.nextRetryAt.getTime());
    expect(await w.sweep()).toMatchObject({ claimed: 1, delivered: 1 });
    expect(w.calls).toHaveLength(1);
    expect(w.deadLetters).toEqual([]);
  });

  it("an absent credential stays permanent: dead-lettered at once, never retried", async () => {
    const w = world([META], { credential: () => Promise.resolve(null) });
    const out = await w.ingest();

    expect(w.calls).toEqual([]);
    expect(w.deadLetters).toHaveLength(1);
    expect(w.queue.only()).toMatchObject({ status: "dead_lettered" });
    expect(w.queue.only().reason).toMatch(/credential conn:\/\/t-1\/meta unresolved/);
    expect(out.record.destinationHistory[0]?.status).toBe("dead_lettered");
  });
});

/** The meta/ga4 endpoints carry the credential as a query parameter when sent. */
function withToken(url: string): string {
  return `${url}${url.includes("?") ? "&" : "?"}access_token=s3cret-token`;
}
