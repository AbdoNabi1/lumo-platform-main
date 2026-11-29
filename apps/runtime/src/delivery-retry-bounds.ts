import { DEFAULT_ENTRY_TIMEOUT_MS } from "@platform/tracking";

import { CLAIM_BUDGET_MS, TX_OPTIONS } from "./tracking/prisma-delivery-retry-queue";

/**
 * The time bounds of one durable-retry pass, in one place, with the relations between them (review finding B4).
 *
 * What a pass does and what bounds it:
 *
 * - It claims up to {@link RETRY_SWEEP_BATCH} rows, leasing each for {@link RETRY_SWEEP_LEASE_MS}.
 * - Before EVERY entry it checks its budget ({@link RETRY_SWEEP_BUDGET_MS}) and renews the lock; claims it
 *   does not reach are released. So no entry STARTS after the budget.
 * - One entry makes ONE vendor attempt (the sweeper's retry policy), and the pass stops waiting for it after
 *   {@link RETRY_ENTRY_TIMEOUT_MS}. So the last entry ends by `budget + entry timeout`.
 * - A claim is bounded by {@link RETRY_CLAIM_BOUND_MS}: its wall-clock cap plus one short transaction.
 *
 * The lock is therefore a SHORT lock ({@link RETRY_LOCK_TTL_MS}) renewed between units of work, sized to the
 * longest single unit; the row lease must outlive the whole pass, or a worker could reclaim rows this pass
 * has not reached. The previous shape (a lock sized to the budget, one budget check per batch of 25) let a batch of
 * slow vendors — up to 718 750 ms of vendor work alone — outlive both.
 */
export const RETRY_SWEEP_BATCH = 25;
export const RETRY_SWEEP_BUDGET_MS = 4 * 60_000;
export const RETRY_ENTRY_TIMEOUT_MS = DEFAULT_ENTRY_TIMEOUT_MS;
export const RETRY_CLAIM_BOUND_MS = CLAIM_BUDGET_MS + TX_OPTIONS.maxWaitMs + TX_OPTIONS.timeoutMs;

/** The longest stretch between two heartbeats: one entry, or one claim. */
export const RETRY_UNIT_BOUND_MS = Math.max(RETRY_ENTRY_TIMEOUT_MS, RETRY_CLAIM_BOUND_MS);

/** Worst case for a whole pass: the last entry starts just inside the budget, then one more claim. */
export const RETRY_PASS_BOUND_MS =
  RETRY_SWEEP_BUDGET_MS + RETRY_ENTRY_TIMEOUT_MS + RETRY_CLAIM_BOUND_MS;

/** Three units of margin: a missed heartbeat or two does not drop the lock under a healthy pass. */
export const RETRY_LOCK_TTL_MS = 3 * RETRY_UNIT_BOUND_MS;

/** Longer than the whole pass: no claimed row comes due again while this pass can still reach it. */
export const RETRY_SWEEP_LEASE_MS = 10 * 60_000;
