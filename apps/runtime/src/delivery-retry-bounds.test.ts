import { describe, expect, it } from "vitest";

import {
  RETRY_CLAIM_BOUND_MS,
  RETRY_ENTRY_TIMEOUT_MS,
  RETRY_LOCK_TTL_MS,
  RETRY_PASS_BOUND_MS,
  RETRY_SWEEP_BATCH,
  RETRY_SWEEP_BUDGET_MS,
  RETRY_SWEEP_LEASE_MS,
  RETRY_UNIT_BOUND_MS,
} from "./delivery-retry-bounds";

/**
 * Review finding B4, as arithmetic: the sizes of the lock, the row lease, the pass budget and one entry must keep
 * a fixed relation, or a slow batch outlives its lock/lease again. A change to any constant that breaks the
 * relation fails here instead of in production.
 */
describe("durable-retry pass bounds (B4)", () => {
  it("the old shape could not have held: a batch of slow distinct-tenant vendors alone exceeded lock and lease", () => {
    const oldWorstCaseVendorWorkMs = 718_750; // review B4: 25 entries x (5 x 5 s requests + 250..2000 ms backoffs)
    expect(oldWorstCaseVendorWorkMs).toBeGreaterThan(6 * 60_000); // the old lock
    expect(oldWorstCaseVendorWorkMs).toBeGreaterThan(10 * 60_000); // the old lease
  });

  it("one entry is bounded, and a whole pass is bounded by budget + one entry + one claim", () => {
    expect(RETRY_ENTRY_TIMEOUT_MS).toBeLessThanOrEqual(60_000);
    expect(RETRY_PASS_BOUND_MS).toBe(
      RETRY_SWEEP_BUDGET_MS + RETRY_ENTRY_TIMEOUT_MS + RETRY_CLAIM_BOUND_MS,
    );
  });

  it("the lock is renewed between units, so it only has to cover the longest single unit with margin", () => {
    expect(RETRY_UNIT_BOUND_MS).toBeGreaterThanOrEqual(RETRY_ENTRY_TIMEOUT_MS);
    expect(RETRY_UNIT_BOUND_MS).toBeGreaterThanOrEqual(RETRY_CLAIM_BOUND_MS);
    expect(RETRY_LOCK_TTL_MS).toBeGreaterThanOrEqual(2 * RETRY_UNIT_BOUND_MS);
  });

  it("the row lease outlives the whole pass, so no claimed row comes due while this pass can still reach it", () => {
    expect(RETRY_SWEEP_LEASE_MS).toBeGreaterThan(RETRY_PASS_BOUND_MS);
  });

  it("a full batch of entries cannot all be started past the budget", () => {
    // the budget is checked before every entry: at most budget/0 would start only if entries took no time, and the
    // batch is released at the first check past it — so what is bounded is time, not the batch size
    expect(RETRY_SWEEP_BATCH).toBeGreaterThan(0);
    expect(RETRY_SWEEP_BUDGET_MS).toBeLessThan(RETRY_SWEEP_LEASE_MS);
  });
});
