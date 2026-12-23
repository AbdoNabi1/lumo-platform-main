import { afterEach, describe, expect, it, vi } from "vitest";
import { digestsSettled, watchDigests } from "./test-harness";

/**
 * The wait that "nothing was sent" assertions rest on: a send follows its digest, so it must see a late digest and what
 * follows it through, under real and faked timers, and leave `digest` as it found it.
 */
const subtle = globalThis.crypto.subtle;
const bytes = new TextEncoder().encode("x");
/** Taken before any test fakes the timers, so a late digest stays late in real time. */
const later = globalThis.setTimeout;

/** A digest that answers late, as on a loaded machine. */
const slow = () =>
  vi.spyOn(subtle, "digest").mockImplementation(async () => {
    await new Promise<void>((resolve) => later(resolve, 20));
    return new ArrayBuffer(32);
  });

/** What a press does: a digest, and only then the send. */
async function press(send: () => void, chained = 1) {
  for (let each = 0; each < chained; each += 1) await subtle.digest("SHA-256", bytes);
  send();
}

let restore: (() => void) | undefined;
afterEach(() => {
  restore?.();
  restore = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("digestsSettled", () => {
  it.each([1, 3])("waits for %s digests in a row and the send after them", async (chained) => {
    slow();
    restore = watchDigests();
    const send = vi.fn();
    void press(send, chained);
    expect(send).not.toHaveBeenCalled();
    await digestsSettled();
    expect(send).toHaveBeenCalledOnce();
  });

  it("waits under faked timers too", async () => {
    vi.useFakeTimers();
    slow();
    restore = watchDigests();
    const send = vi.fn();
    void press(send);
    await digestsSettled();
    expect(send).toHaveBeenCalledOnce();
  });

  it("is not stopped by a digest that fails", async () => {
    vi.spyOn(subtle, "digest").mockRejectedValue(new Error("no digest"));
    restore = watchDigests();
    const failed = vi.fn();
    void press(vi.fn()).catch(failed);
    await digestsSettled();
    expect(failed).toHaveBeenCalledOnce();
  });

  it("leaves digest as it found it, and refuses to wait for nothing", async () => {
    const before = subtle.digest;
    watchDigests()();
    expect(subtle.digest).toBe(before);
    await expect(digestsSettled()).rejects.toThrow("trackDigests");
  });
});
