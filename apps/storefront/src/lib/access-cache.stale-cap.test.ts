import { describe, expect, it, vi } from "vitest";
import { createAccessReader } from "./access-cache";

/**
 * Opus ruling on the store lock's stale-while-revalidate: a value older than the 15 s TTL is served at
 * once (and refreshed in the background) for at most 60 s more. Past that the visitor waits for the
 * Runtime, so a store the merchant locked (or a password they rotated) is never admitted on a
 * minutes-old answer just because traffic was low. Only an unanswerable Runtime still falls back to the
 * last known value, within the configured `staleMs`, exactly as before this change.
 */
const open = { locked: false, accessVersion: 1 };
const locked = { locked: true, accessVersion: 2 };
const TTL = 15_000;
const CAP = TTL + 60_000;

function setup(options: { staleMs?: number } = {}) {
  let t = 0;
  const fetchAccess = vi
    .fn<(shopId: string) => Promise<typeof open>>()
    .mockResolvedValueOnce(open)
    .mockResolvedValue(locked);
  const waits: Promise<unknown>[] = [];
  const read = createAccessReader({
    fetchAccess,
    now: () => t,
    ttlMs: TTL,
    staleMs: options.staleMs ?? 300_000,
  });
  return {
    fetchAccess,
    waits,
    at: (ms: number) => {
      t = ms;
    },
    read: (shopId = "s") => read(shopId, { waitUntil: (p) => void waits.push(p) }),
  };
}

describe("the stale window is capped at 60 s past the TTL", () => {
  it("serves the old value at once at the edge of the window (75 s), refreshing in the background", async () => {
    expect.hasAssertions();
    const s = setup();
    await s.read();
    s.at(CAP);

    expect(await s.read()).toEqual(open);

    expect(s.waits).toHaveLength(1);
    await Promise.all(s.waits);
    s.at(CAP + 1);
    expect(await s.read()).toEqual(locked);
  });

  it("waits for the Runtime one millisecond past the window, and returns the CURRENT state", async () => {
    expect.hasAssertions();
    const s = setup();
    await s.read();
    s.at(CAP + 1);

    expect(await s.read()).toEqual(locked);

    expect(s.fetchAccess).toHaveBeenCalledTimes(2);
    expect(s.waits).toHaveLength(0); // awaited in the request, not handed to waitUntil
  });

  it("holds even when the configured stale limit is far larger (5 min): 2 min old is awaited", async () => {
    expect.hasAssertions();
    const s = setup({ staleMs: 300_000 });
    await s.read();
    s.at(120_000);
    expect(await s.read()).toEqual(locked);
  });

  it("a smaller configured stale limit still wins (never extends the window)", async () => {
    expect.hasAssertions();
    const s = setup({ staleMs: 30_000 });
    await s.read();
    s.at(30_001);
    expect(await s.read()).toEqual(locked);
    expect(s.waits).toHaveLength(0);
  });

  it("past the window with the Runtime down: the last value still stands inside staleMs, then it fails closed", async () => {
    expect.hasAssertions();
    let t = 0;
    const fetchAccess = vi
      .fn<(shopId: string) => Promise<typeof open>>()
      .mockResolvedValueOnce(open)
      .mockRejectedValue(new Error("down"));
    const read = createAccessReader({ fetchAccess, now: () => t, ttlMs: TTL, staleMs: 300_000 });
    await read("s");

    t = CAP + 1;
    expect(await read("s")).toEqual(open); // the Runtime could not answer: nothing newer exists
    t = 300_001;
    await expect(read("s")).rejects.toThrow("down");
  });

  it("a cold read still waits and fails closed", async () => {
    expect.hasAssertions();
    const fetchAccess = vi
      .fn<(shopId: string) => Promise<typeof open>>()
      .mockRejectedValue(new Error("down"));
    const read = createAccessReader({ fetchAccess, now: () => 0, ttlMs: TTL, staleMs: 300_000 });
    await expect(read("s")).rejects.toThrow("down");
  });
});
