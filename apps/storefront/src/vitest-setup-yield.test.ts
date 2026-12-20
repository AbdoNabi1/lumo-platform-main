import { describe, expect, it, onTestFinished, vi } from "vitest";

const realSetImmediate = globalThis.setImmediate;

/**
 * Witness for the per-test event-loop yield in `vitest.setup.ts` (Vitest 3.2 `onTaskUpdate` timeout,
 * vitest-dev/vitest#8164). `onTestFinished` runs after every `afterEach` hook, so the assertion in it proves that the
 * setup `afterEach` ran and turned the REAL event loop after the test's own hooks: a microtask-only yield leaves
 * `turned` false, and a yield through the faked `setImmediate` (this test calls `vi.useFakeTimers()` and does not
 * restore it in the body) never resolves and fails on `hookTimeout`.
 */
describe("vitest.setup.ts event-loop yield (storefront)", () => {
  it("turns the real event loop after every test, even with fake timers on", () => {
    let turned = false;
    vi.useFakeTimers();
    realSetImmediate(() => {
      turned = true;
    });
    onTestFinished(() => {
      vi.useRealTimers();
      expect(turned).toBe(true);
    });
    // The flag must still be false here: the real loop has not turned inside the test body.
    expect(turned).toBe(false);
  });
});
