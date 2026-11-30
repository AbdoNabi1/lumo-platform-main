/**
 * Tracking P1-D2: parking a transient failure, and the sweeper that retries it inside the vendor window.
 * Everything runs against in-memory ports (a real Postgres claim is covered by the app-level
 * integration test); the vendor is a scripted HTTP transport. The world lives in `testing/retry-world.ts`.
 */

import { beforeEach, describe, expect, it } from "vitest";

import type { DestinationDefinition } from "../delivery/destination";
import type { EventRecord } from "../inspector/event-record";
import { receiveAndDeliver } from "./delivery-runtime";
import {
  DAY,
  envelope,
  EVENT_TIME_MS,
  FAIL_503,
  GA4,
  HOUR,
  META,
  MINUTE,
  T0,
  world,
} from "./testing/retry-world";

describe("parking a transient failure (P1-D2)", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("an exhausted 503 is parked, not dead-lettered, with the vendor window and the first slot", async () => {
    const w = world([GA4]);
    w.replies.push(FAIL_503, FAIL_503);
    const out = await w.ingest();

    expect(out.results[0]?.result.outcome).toMatchObject({
      status: "dead_lettered",
      retryable: true,
    });
    expect(w.deadLetters).toEqual([]);
    const row = w.queue.only();
    expect(row).toMatchObject({
      tenantId: "t-1",
      eventId: "01919d1e-0000-7000-8000-000000000001",
      destination: "ga4.mp.shop",
      platform: "ga4",
      attempts: 1,
      status: "pending",
    });
    expect(row.eventTimestamp.getTime()).toBe(EVENT_TIME_MS);
    expect(row.windowExpiresAt.getTime()).toBe(EVENT_TIME_MS + 72 * HOUR);
    expect(row.nextRetryAt.getTime()).toBe(T0 + MINUTE);
    // The record says "retrying", not "dead_lettered": the event is not lost.
    expect(out.record.destinationHistory[0]?.status).toBe("retrying");
    expect(out.record.state).toBe("processing");
    expect(out.record.destinationHistory[0]?.attempts.at(-1)?.outcome).toBe("retryable_failure");
  });

  it("Meta's window is 7 days minus 1 hour", async () => {
    const w = world([META]);
    w.replies.push(FAIL_503, FAIL_503);
    await w.ingest();
    expect(w.queue.only().windowExpiresAt.getTime()).toBe(EVENT_TIME_MS + 7 * DAY - HOUR);
  });

  it("a permanent refusal is dead-lettered at once, its row ended, never parked", async () => {
    const w = world([META]);
    w.replies.push({ status: 400 });
    const out = await w.ingest();
    // the intent row exists from the append, and the first send ended it: nothing is left to the sweeper
    expect(w.queue.only()).toMatchObject({ status: "dead_lettered", leaseToken: null });
    expect(w.queue.only().reason).toMatch(/^permanent_refusal: /);
    expect(w.deadLetters).toHaveLength(1);
    expect(out.record.destinationHistory[0]?.status).toBe("dead_lettered");
  });

  it("without a retry queue an exhausted failure is dead-lettered exactly as before", async () => {
    const w = world([META]);
    w.replies.push(FAIL_503, FAIL_503);
    const { retryQueue: _unused, ...withoutQueue } = w.ingestDeps;
    void _unused;
    const out = await receiveAndDeliver(withoutQueue, { envelope: envelope(), routing: w.routing });
    expect(w.deadLetters).toHaveLength(1);
    expect(out.record.destinationHistory[0]?.status).toBe("dead_lettered");
  });

  it("when the queue cannot take the record nothing is sent: the error reaches the consumer's retry", async () => {
    const w = world([META]);
    w.queue.failAppend = true;
    await expect(w.ingest()).rejects.toThrow("queue down");
    expect(w.calls).toEqual([]);
    expect(w.store.size).toBe(0);
    expect(w.queue.rows.size).toBe(0);
  });

  it("when the queue cannot be written after the send, the row stays leased and the sweeper settles it", async () => {
    const w = world([META]);
    w.replies.push(FAIL_503, FAIL_503);
    w.queue.failOnce.add("reschedule");
    const out = await w.ingest();
    // still an open delivery, not a dead letter, and no row was lost
    expect(out.record.destinationHistory[0]?.status).toBe("retrying");
    expect(w.deadLetters).toEqual([]);
    expect(w.queue.only().status).toBe("pending");

    w.setNow(T0 + 11 * MINUTE); // the first send's lease has run out
    const report = await w.sweep();
    expect(report).toMatchObject({ claimed: 1, delivered: 1 });
  });

  it("the jitter source spreads the first slot over ±20%, still inside the window", async () => {
    const early = world([GA4]);
    early.replies.push(FAIL_503, FAIL_503);
    await receiveAndDeliver(
      { ...early.ingestDeps, random: () => 0 },
      { envelope: envelope(), routing: early.routing },
    );
    expect(early.queue.only().nextRetryAt.getTime()).toBe(T0 + Math.round(MINUTE * 0.8));

    const late = world([GA4]);
    late.replies.push(FAIL_503, FAIL_503);
    await receiveAndDeliver(
      { ...late.ingestDeps, random: () => 0.999999 },
      { envelope: envelope(), routing: late.routing },
    );
    expect(late.queue.only().nextRetryAt.getTime()).toBeGreaterThan(T0 + Math.round(MINUTE * 1.19));
  });
});

describe("the sweeper (P1-D2)", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  async function parked(destinations: readonly DestinationDefinition[] = [META]) {
    const w = world(destinations);
    w.replies.push(FAIL_503, FAIL_503);
    await w.ingest();
    expect(w.queue.rows.size).toBe(destinations.length);
    w.calls.length = 0;
    return w;
  }

  it("does nothing before the first slot is due", async () => {
    const w = await parked();
    const report = await w.sweep();
    expect(report).toEqual({
      claimed: 0,
      delivered: 0,
      rescheduled: 0,
      deadLettered: 0,
      errored: 0,
      released: 0,
      lostLease: 0,
    });
    expect(w.calls).toEqual([]);
  });

  it("re-delivers with the SAME event id and settles delivered, even though the processed marker exists", async () => {
    const w = await parked();
    const first = JSON.stringify(
      w.store.values().next().value?.destinationHistory[0]?.renderedPayload,
    );
    w.setNow(T0 + 2 * MINUTE);
    const report = await w.sweep();

    expect(report).toMatchObject({ claimed: 1, delivered: 1, rescheduled: 0, deadLettered: 0 });
    expect(w.calls).toHaveLength(1);
    expect(w.calls[0]?.body.data?.[0]?.event_id).toBe("lead_01919d1e-0000-7000-8000-000000000001");
    // Byte-identical to the stored payload — nothing was re-mapped.
    expect(JSON.stringify(w.calls[0]?.body)).toBe(first);
    expect(w.queue.only()).toMatchObject({ status: "delivered" });

    const record = w.store.values().next().value as EventRecord;
    expect(record.destinationHistory[0]?.status).toBe("delivered");
    expect(record.state).toBe("delivered");
    // attempts are numbered on from the in-process ones
    expect(record.destinationHistory[0]?.attempts.map((a) => a.attempt)).toEqual([1, 2, 3]);
  });

  it("a vendor that fails again is rescheduled on the backoff, counting the round", async () => {
    const w = await parked();
    w.setNow(T0 + 2 * MINUTE);
    w.replies.push(FAIL_503, FAIL_503);
    const report = await w.sweep();

    expect(report).toMatchObject({ claimed: 1, rescheduled: 1, delivered: 0 });
    // one vendor attempt per durable round: the second 503 was not spent in a sleep loop
    expect(w.calls).toHaveLength(1);
    const row = w.queue.only();
    expect(row).toMatchObject({ status: "pending", attempts: 2 });
    expect(row.nextRetryAt.getTime()).toBe(T0 + 2 * MINUTE + 5 * MINUTE);
    expect(row.lastError).not.toContain("s3cret");
    expect(w.deadLetters).toEqual([]);
  });

  it("is capped by the window: a final try near the end, then dead-lettered window_closed", async () => {
    const w = await parked([GA4]);
    const expires = EVENT_TIME_MS + 72 * HOUR;

    // Walk the schedule with a vendor that never recovers.
    let guard = 0;
    for (;;) {
      const row = w.queue.only();
      if (row.status !== "pending") break;
      expect(row.nextRetryAt.getTime()).toBeLessThanOrEqual(expires - 2 * MINUTE);
      w.setNow(row.nextRetryAt.getTime());
      w.replies.push(FAIL_503);
      await w.sweep();
      guard += 1;
      expect(guard).toBeLessThan(40);
    }

    const row = w.queue.only();
    expect(row.status).toBe("dead_lettered");
    expect(row.reason).toMatch(/^window_closed: /);
    expect(w.deadLetters).toHaveLength(1);
    expect(w.deadLetters[0]?.messageId).toBe("01919d1e-0000-7000-8000-000000000001");
    expect(guard).toBeGreaterThanOrEqual(5);
    const record = w.store.values().next().value as EventRecord;
    expect(record.destinationHistory[0]?.status).toBe("dead_lettered");
  });

  it("a delivery found past its window is dead-lettered without a send", async () => {
    const w = await parked([GA4]);
    w.setNow(EVENT_TIME_MS + 73 * HOUR);
    const report = await w.sweep();
    expect(report).toMatchObject({ claimed: 1, deadLettered: 1 });
    expect(w.calls).toEqual([]);
    expect(w.queue.only()).toMatchObject({ status: "dead_lettered", reason: "window_expired" });
    expect(w.deadLetters).toHaveLength(1);
  });

  it("a permanent refusal on retry is dead-lettered with the reason", async () => {
    const w = await parked();
    w.setNow(T0 + 2 * MINUTE);
    w.replies.push({ status: 400 });
    const report = await w.sweep();
    expect(report).toMatchObject({ claimed: 1, deadLettered: 1 });
    expect(w.queue.only().reason).toMatch(/^permanent_refusal: /);
    expect(w.calls).toHaveLength(1); // one send, no retry of a 400
    expect(w.deadLetters).toHaveLength(1);
  });

  it("a destination removed since is dead-lettered as destination_unavailable", async () => {
    const w = await parked();
    w.setNow(T0 + 2 * MINUTE);
    const report = await w.sweep({
      runtimeFor: () =>
        Promise.resolve({
          ...w.runtime,
          destinations: { resolve: () => null, resolveVersion: () => null, listActive: () => [] },
        }),
    });
    expect(report).toMatchObject({ deadLettered: 1 });
    expect(w.queue.only().reason).toBe("destination_unavailable");
    expect(w.calls).toEqual([]);
  });

  it("an open circuit defers without counting a failed round or calling the vendor", async () => {
    const w = await parked();
    w.setNow(T0 + 2 * MINUTE);
    // Trip the destination's breaker: three fresh failures.
    w.runtime.destinationState.set(META.key, {
      ...w.runtime.destinationState.get(META, T0),
      circuit: {
        state: "open",
        failures: 99,
        openedAtMs: T0 + 2 * MINUTE,
        halfOpenSuccesses: 0,
      } as never,
    });
    const report = await w.sweep();
    expect(report).toMatchObject({ claimed: 1, rescheduled: 1 });
    expect(w.calls).toEqual([]);
    const row = w.queue.only();
    expect(row.attempts).toBe(1);
    expect(row.nextRetryAt.getTime()).toBe(T0 + 2 * MINUTE + MINUTE);
  });

  it("one entry that throws does not stop the pass", async () => {
    const w = world([META, GA4]);
    w.replies.push(FAIL_503, FAIL_503, FAIL_503, FAIL_503);
    await w.ingest();
    expect(w.queue.rows.size).toBe(2);
    w.setNow(T0 + 2 * MINUTE);
    let calls = 0;
    const report = await w.sweep({
      runtimeFor: () => {
        calls += 1;
        return calls === 1
          ? Promise.reject(new Error("registry down"))
          : Promise.resolve(w.runtime);
      },
    });
    expect(report).toMatchObject({ claimed: 2, errored: 1, delivered: 1 });
  });
});
