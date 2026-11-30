/**
 * Review finding B4: a slow batch must not outlive its lock and leases, and a worker whose lease ran out must not
 * overwrite the one that took the row after it.
 *
 * The clock is a fake the vendor call moves (every send "takes" five seconds), the workers run side by side against
 * one queue, and the rows span several tenants. What is asserted is what the vendor received and what the queue ended
 * up holding — never a timing of the test itself.
 */

import { beforeEach, describe, expect, it } from "vitest";

import { INITIAL_CIRCUIT } from "../delivery/resilience";
import { envelope, FAIL_503, META, MINUTE, T0, world, type World } from "./testing/retry-world";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANTS = ["t-1", "t-2", "t-3", "t-4", "t-5"];

/** `perTenant` parked deliveries for each of five tenants, all due one minute after T0. */
async function parkedMixedTenants(perTenant: number): Promise<{ w: World; eventIds: string[] }> {
  const w = world([META]);
  const eventIds: string[] = [];
  for (const tenant of TENANTS) {
    for (let n = 0; n < perTenant; n += 1) {
      const eventId = `evt-${tenant}-${String(n).padStart(2, "0")}`;
      eventIds.push(eventId);
      w.replies.push(FAIL_503, FAIL_503);
      await w.ingest(envelope(eventId, tenant));
    }
  }
  expect(w.queue.rows.size).toBe(TENANTS.length * perTenant);
  // Every tenant here shares one destination key, so the parking failures tripped the one breaker; each real
  // tenant has its own runtime and state. Start the sweeps with it closed.
  w.runtime.destinationState.set(META.key, {
    circuit: INITIAL_CIRCUIT,
    rateLimit: w.runtime.destinationState.get(META, T0).rateLimit,
  });
  // (an open breaker answered some parking sends without calling the vendor: drop the replies left over)
  w.replies.length = 0;
  w.calls.length = 0;
  w.setNow(T0 + 2 * MINUTE);
  return { w, eventIds };
}

const sentEventIds = (w: World): (string | undefined)[] =>
  w.calls.map((call) => call.body.data?.[0]?.event_id);

describe("a slow mixed-tenant batch with side-by-side workers (B4)", () => {
  it("checks its budget before every entry, hands back what it did not reach, and never sends one event twice", async () => {
    const { w, eventIds } = await parkedMixedTenants(6); // 30 rows over 5 tenants
    w.hooks.advanceMs = 5_000; // every vendor call takes five seconds of fake time

    // Two workers at once, each with a one-minute budget: far fewer than the 25 claimed entries fit.
    const options = { batchSize: 25, leaseMs: 10 * MINUTE, budgetMs: MINUTE };
    const [first, second] = await Promise.all([w.sweep(options), w.sweep(options)]);

    expect(first.claimed + second.claimed).toBeGreaterThan(0);
    // the budget stopped both: some claims were handed back instead of sitting out their ten-minute lease
    expect(first.released + second.released).toBeGreaterThan(0);
    expect(first.delivered + second.delivered).toBeLessThan(25);
    expect(first.errored + second.errored).toBe(0);
    // the released rows are due again at once and held by nobody
    const released = [...w.queue.rows.values()].filter(
      (row) => row.status === "pending" && row.leaseToken === null,
    );
    expect(released.length).toBeGreaterThan(0);

    // keep sweeping until every row is delivered
    let guard = 0;
    while ([...w.queue.rows.values()].some((row) => row.status === "pending")) {
      await Promise.all([w.sweep(options), w.sweep(options)]);
      guard += 1;
      expect(guard).toBeLessThan(10);
    }

    // exactly one send per event: the claims never overlapped, and a released claim was not also sent
    const sent = sentEventIds(w);
    expect(sent).toHaveLength(eventIds.length);
    expect(new Set(sent).size).toBe(eventIds.length);
    expect([...w.queue.rows.values()].every((row) => row.status === "delivered")).toBe(true);
  });

  it("stops at once when the caller's lock is gone, handing back every claim it had not started", async () => {
    const { w } = await parkedMixedTenants(2); // 10 rows
    let beats = 0;
    // alive before the claim and before the first entry, gone before the second
    const heartbeat = (): Promise<boolean> => {
      beats += 1;
      return Promise.resolve(beats <= 2);
    };

    const report = await w.sweep({ batchSize: 10, heartbeat });

    expect(report).toMatchObject({ claimed: 10, delivered: 1, released: 9, errored: 0 });
    expect(w.calls).toHaveLength(1);
    const pending = [...w.queue.rows.values()].filter((row) => row.status === "pending");
    expect(pending).toHaveLength(9);
    expect(pending.every((row) => row.leaseToken === null)).toBe(true);
  });

  it("stops waiting for one hung entry and carries on with the rest", async () => {
    const { w } = await parkedMixedTenants(1); // 5 rows
    let first = true;
    const report = await w.sweep({
      batchSize: 10,
      entryTimeoutMs: 25,
      runtimeFor: () => {
        if (first) {
          first = false;
          return new Promise(() => undefined); // the registry never answers
        }
        return Promise.resolve(w.runtime);
      },
    });
    expect(report).toMatchObject({ claimed: 5, delivered: 4, errored: 1 });
  });
});

describe("a worker whose lease ran out cannot overwrite the one that took the row (B4)", () => {
  /** Holds the vendor call of the first sender until the test lets it go; returns the release switch. */
  function holdFirstSend(w: World): () => void {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let held = false;
    w.hooks.beforeSend = () => {
      if (held) return Promise.resolve();
      held = true;
      return gate;
    };
    return open;
  }

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it("a stale sweeper's late success changes nothing: the newer owner's schedule stands", async () => {
    const { w } = await parkedMixedTenants(1);
    const open = holdFirstSend(w);

    // worker 1 claims all five rows and is stuck inside its first vendor call
    const stale = w.sweep({ batchSize: 10, leaseMs: 10 * MINUTE, budgetMs: 4 * MINUTE });
    await settle();
    expect(w.calls).toHaveLength(1);

    // its lease runs out; worker 2 takes the rows. The first one fails again and is rescheduled.
    w.setNow(T0 + 15 * MINUTE);
    w.replies.push(FAIL_503);
    const fresh = await w.sweep({ batchSize: 10, leaseMs: 10 * MINUTE, budgetMs: 4 * MINUTE });
    expect(fresh).toMatchObject({ claimed: 5, rescheduled: 1, delivered: 4 });
    const rescheduled = [...w.queue.rows.values()].filter((row) => row.status === "pending");
    expect(rescheduled).toHaveLength(1);
    const before = { ...rescheduled[0]! };
    expect(before.attempts).toBe(2);

    // worker 1's vendor call finally returns 200 — and its settlement finds the token changed
    open();
    const report = await stale;

    expect(report).toMatchObject({ delivered: 0, lostLease: 1 });
    expect(w.queue.rowOf(before)).toMatchObject({
      status: "pending",
      attempts: 2,
      leaseToken: null,
    });
    expect(w.queue.rowOf(before)?.nextRetryAt.getTime()).toBe(before.nextRetryAt.getTime());
    // and its leftover claims were handed back with its stale tokens: the delivered rows stay delivered
    expect(report.released).toBe(4);
    expect([...w.queue.rows.values()].filter((row) => row.status === "delivered")).toHaveLength(4);
  });

  it("the first send is fenced too: a late settlement cannot undo what the sweeper did", async () => {
    const w = world([META]);
    const open = holdFirstSend(w);
    // the first send holds its rows under its own token, and is stuck inside the vendor call
    const first = w.ingest(envelope(), { newLeaseToken: () => "first-send" });
    await settle();
    expect(w.queue.only()).toMatchObject({ status: "pending", leaseToken: "first-send" });

    // ten minutes later the sweeper takes the row and delivers it
    w.setNow(T0 + 11 * MINUTE);
    expect(await w.sweep()).toMatchObject({ claimed: 1, delivered: 1 });
    expect(w.queue.only().status).toBe("delivered");

    // the stuck first send returns 503 and tries to reschedule the row it no longer owns
    w.replies.unshift(FAIL_503, FAIL_503);
    open();
    await first;
    expect(w.queue.only()).toMatchObject({ status: "delivered", attempts: 0, leaseToken: null });
  });
});
