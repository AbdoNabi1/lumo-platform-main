/**
 * The durable retry queue's port (Tracking P1-D2).
 *
 * `tracking_event_records` is append-only by design — there is no update path — so "this destination
 * still has to be tried again at <time>" cannot live on it. It lives behind this port instead, one
 * entry per (tenant, event, destination). Tracking defines the contract; the runtime app wires a
 * Postgres adapter (`tracking.delivery_retries`) and tests wire a fake.
 *
 * What the queue holds is deliberately thin — ids, a round counter, timestamps and a short error —
 * because everything needed to send again (the rendered payload, the envelope, the consent snapshot)
 * is already in the immutable event record, and re-reading it from there is what guarantees the retry
 * sends the SAME bytes under the SAME `event_id`.
 *
 * ## Intent rows (review finding B1)
 *
 * A row exists for EVERY routed destination from the moment the event record exists: the record and one
 * "intent" row per destination are written in ONE transaction (`appendWithIntents`). The first, in-process
 * send settles its own row. A crash, a thrown error or a lost acknowledgement anywhere after the append
 * therefore leaves a due row the sweeper picks up — the existence of the record never stands in for "delivered".
 *
 * ## Fencing (review finding B4)
 *
 * Whoever holds a row holds a random `leaseToken` — written by the claim, or by the append for the first
 * in-process send. Settling, rescheduling and releasing require that token, so a sweeper whose lease ran out
 * (and whose row another worker took) cannot overwrite the newer owner's schedule or outcome: its write finds
 * the token changed and reports `false`.
 */

import type { DeliveryOutcome } from "../delivery/delivery-pipeline";
import type { DestinationDefinition, DestinationKey } from "../delivery/destination";
import { planNextRetry, windowExpiresAtMs, type NextRetry } from "../delivery/retry-schedule";
import type { EnrichedEnvelope } from "../envelope/envelope";
import type { DeliveryState, EventRecord } from "../inspector/event-record";

/** Identifies one parked delivery. */
export interface DeliveryRetryKey {
  readonly tenantId: string;
  readonly eventId: string;
  readonly destination: DestinationKey;
}

export interface DeliveryRetryEntry extends DeliveryRetryKey {
  /** The destination's vendor family (`ga4`, `meta`, …): selects the window. */
  readonly platform: string;
  /**
   * Failed delivery rounds so far. 0 for an intent row nothing has been sent for yet; the in-process batch
   * that fails is round 1. Drives the backoff.
   */
  readonly attempts: number;
  /** The event's own time — the vendor window runs from here. */
  readonly eventTimestamp: Date;
  /** After this instant the vendor no longer takes the event: dead-letter, never send. */
  readonly windowExpiresAt: Date;
  readonly nextRetryAt: Date;
  /** Short error text of the last failure (also kept in the record's attempt list). */
  readonly lastError: string | null;
}

/** A claimed entry: the row plus the lease token its settlement must present. */
export interface ClaimedRetryEntry extends DeliveryRetryEntry {
  readonly leaseToken: string;
}

/** Whether a destination of a STORED record can still be sent to (the registry as it is now). */
export type StoredDestinationAvailability =
  | { readonly kind: "available"; readonly platform: string }
  /** Disabled or removed since the record was written: nothing can be sent, so the work is settled, not queued. */
  | {
      readonly kind: "unavailable";
      readonly reason: string;
      /** The vendor family when the registry still knows it; absent for a removed destination. */
      readonly platform?: string;
    };

/** Answers {@link StoredDestinationAvailability} for a destination key found in a stored record. */
export type StoredDestinationLookup = (key: DestinationKey) => StoredDestinationAvailability;

/** A stored destination whose work was durably settled as unavailable instead of being queued. */
export interface SettledUnavailable {
  readonly destination: DestinationKey;
  readonly reason: string;
}

export type AppendWithIntentsOutcome =
  /** The record and every intent row were written. The caller holds the rows under its `leaseToken`. */
  | { readonly kind: "appended" }
  /**
   * The record already existed (the exact `(tenant, event)` base constraint). Nothing was sent here: the rows of
   * the first attempt are left to their owner or to the sweeper. Every destination the STORED record shows
   * unfinished and that has no row yet was dealt with in the same transaction — given a due row (`backfilled`)
   * or, when it can no longer be sent to, a terminal dead-lettered row (`unavailable`).
   */
  | {
      readonly kind: "duplicate";
      readonly record: EventRecord;
      readonly backfilled: number;
      readonly unavailable: readonly SettledUnavailable[];
    };

export interface DeliveryRetryQueuePort {
  /**
   * Appends the immutable base record AND one pending intent row per entry in ONE transaction, the rows
   * leased to `leaseToken` until their `nextRetryAt`. Either both exist afterwards or neither does.
   *
   * When the record already exists (only the base `(tenant, event)` unique constraint counts — any other
   * failure is thrown), nothing is overwritten: the existing record is read back and EVERY destination it shows
   * unfinished is enumerated from the stored record itself — not from today's routing. One with a row is left
   * alone; one without gets a due row built from the stored data (`planStoredResume`), or, when `lookup` says it
   * can no longer be sent to, a terminal dead-lettered row. All of it commits with the read, so the caller may
   * acknowledge without sending only once every stored unfinished destination is queued or settled.
   */
  appendWithIntents(input: {
    readonly record: EventRecord;
    readonly intents: readonly DeliveryRetryEntry[];
    readonly leaseToken: string;
    readonly at: Date;
    readonly lookup: StoredDestinationLookup;
  }): Promise<AppendWithIntentsOutcome>;
  /**
   * Takes up to `limit` pending entries due at `now`, oldest first, and LEASES them: each returned
   * entry's `nextRetryAt` is pushed `leaseMs` ahead and a fresh random `leaseToken` is written, so a second
   * sweeper (or a crashed one coming back) does not take it too. A lease is not a settlement — an entry
   * whose sweeper died is simply due again, under a new token.
   */
  claimDue(input: {
    readonly limit: number;
    readonly now: Date;
    readonly leaseMs: number;
  }): Promise<readonly ClaimedRetryEntry[]>;
  /** Each settling call applies only while the row is pending AND still holds `leaseToken`; `false` ⇒ it did not. */
  markDelivered(key: DeliveryRetryKey, leaseToken: string, at: Date): Promise<boolean>;
  reschedule(
    key: DeliveryRetryKey,
    leaseToken: string,
    change: {
      readonly attempts: number;
      readonly nextRetryAt: Date;
      readonly lastError: string | null;
    },
    at: Date,
  ): Promise<boolean>;
  /** Ends the entry for good with a human-readable reason (window closed, permanent refusal, …). */
  markDeadLettered(
    key: DeliveryRetryKey,
    leaseToken: string,
    reason: string,
    at: Date,
  ): Promise<boolean>;
  /** Gives claims this sweeper did not get to back to the queue, due now, each only if it still holds its token. */
  release(claims: readonly ClaimedRetryEntry[], at: Date): Promise<void>;
}

/** What a delivery outcome means for the durable queue. */
export type RetryDisposition =
  /** Nothing left to do for this destination. */
  | { readonly kind: "done" }
  /** Will never succeed as sent: a gate refused it or the vendor refused it for good. */
  | { readonly kind: "permanent"; readonly reason: string }
  /** May succeed later. `countsAsFailure` is false for a deferral where no vendor call was made. */
  | {
      readonly kind: "transient";
      readonly error: string;
      readonly countsAsFailure: boolean;
      readonly delayMs?: number;
    };

/** How long an open circuit or an empty token bucket is given before the next look. */
const CIRCUIT_RECHECK_MS = 60_000;
const MIN_RATE_LIMIT_WAIT_MS = 5_000;

/**
 * The one place that decides transient versus permanent (the Segment rule the queue research settled
 * on): 5xx, timeouts, 408/429, a credential store that could not be read — the adapter's `retryable` —
 * retry; a 4xx, a missing credential, a revoked token, a vendor's own validation refusal, or any enforcement
 * gate (consent, hashing, mapping…) never will, so it is dead-lettered with its reason instead of being
 * re-sent until the window closes.
 */
export function dispositionOf(outcome: DeliveryOutcome): RetryDisposition {
  switch (outcome.status) {
    case "delivered":
    case "skipped_duplicate":
      return { kind: "done" };
    case "blocked":
      return {
        kind: "permanent",
        reason: `blocked: ${outcome.failure.gate}: ${outcome.failure.detail}`,
      };
    case "dead_lettered":
      return outcome.retryable === true
        ? { kind: "transient", error: outcome.error, countsAsFailure: true }
        : { kind: "permanent", reason: `permanent_refusal: ${outcome.error}` };
    case "circuit_open":
      return {
        kind: "transient",
        error: "circuit_open",
        countsAsFailure: false,
        delayMs: CIRCUIT_RECHECK_MS,
      };
    case "rate_limited":
      return {
        kind: "transient",
        error: "rate_limited",
        countsAsFailure: false,
        delayMs: Math.max(outcome.retryAfterMs, MIN_RATE_LIMIT_WAIT_MS),
      };
  }
}

/** The error text kept on a retry row: short, and already scrubbed of credentials by the adapter. */
const MAX_STORED_ERROR_CHARS = 200;

export function storableError(error: string): string {
  const flat = error.replace(/\s+/g, " ").trim();
  return flat.length <= MAX_STORED_ERROR_CHARS
    ? flat
    : `${flat.slice(0, MAX_STORED_ERROR_CHARS - 1)}…`;
}

/** The event's own time in epoch ms — the instant a vendor window runs from. */
export function eventTimeMs(envelope: EnrichedEnvelope): number {
  const parsed = Date.parse(envelope.timestamp);
  return Number.isFinite(parsed) ? parsed : envelope.eventTimestampMs;
}

/** How long the first, in-process send holds its intent rows before the sweeper may take them. */
export const INITIAL_INTENT_LEASE_MS = 10 * 60_000;

/**
 * The intent row for one routed destination of an event: due when the first send's lease ends, no failed
 * round yet. The window is the vendor's, counted from the event's own time (the same rule the sweeper applies).
 */
export function buildIntent(input: {
  readonly envelope: EnrichedEnvelope;
  readonly destination: DestinationDefinition;
  readonly now: Date;
  readonly leaseMs: number;
}): DeliveryRetryEntry {
  const eventMs = eventTimeMs(input.envelope);
  return {
    tenantId: input.envelope.tenancy.tenantId,
    eventId: input.envelope.eventId,
    destination: input.destination.key,
    platform: input.destination.platform,
    attempts: 0,
    eventTimestamp: new Date(eventMs),
    windowExpiresAt: new Date(windowExpiresAtMs(input.destination.platform, eventMs)),
    nextRetryAt: new Date(input.now.getTime() + input.leaseMs),
    lastError: null,
  };
}

/** Destination outcomes that need no further sending: a row would only be dead weight. */
const SETTLED_STATES: readonly DeliveryState[] = [
  "delivered",
  "dead_lettered",
  "blocked",
  "excluded",
];

/**
 * The stored event's own time: the envelope's, else the capture time the record itself carries, else `fallback`.
 * Never an invalid date - a row with one could not be written.
 */
function storedEventTimeMs(record: EventRecord, fallback: Date): number {
  const own = Date.parse(record.envelope.timestamp);
  if (Number.isFinite(own)) return own;
  const stamped = record.envelope.eventTimestampMs;
  if (typeof stamped === "number" && Number.isFinite(stamped)) return stamped;
  const captured = Date.parse(record.capturedAt);
  return Number.isFinite(captured) ? captured : fallback.getTime();
}

/** What a duplicate append must do for the destinations of a stored record. */
export interface StoredResumePlan {
  /** Pending rows to create, due at once and held by nobody. */
  readonly create: readonly DeliveryRetryEntry[];
  /** Rows to create already dead-lettered: the destination is disabled or removed, nothing can be sent. */
  readonly unavailable: readonly (DeliveryRetryEntry & { readonly reason: string })[];
}

/**
 * What a duplicate append must do (pure, so it is tested without a database).
 *
 * It enumerates the STORED record's destinations, never the current routing: a destination the record shows
 * unfinished (not delivered, dead-lettered, blocked or excluded) and that has no row yet needs one, whatever the
 * routing says today — an enabled destination that stopped matching a rule still owes its historical event. The
 * row is built from the stored envelope (event time → vendor window) and history entry (payload stays in the
 * record; attempts so far). If `lookup` says the destination can no longer be sent to, it is planned as
 * `unavailable` — a terminal row with a reason — instead of being left pending without any row. Rows that
 * exist, pending, delivered or dead-lettered, are left exactly as they are.
 */
export function planStoredResume(input: {
  readonly record: EventRecord;
  readonly existing: readonly DestinationKey[];
  readonly lookup: StoredDestinationLookup;
  readonly at: Date;
}): StoredResumePlan {
  const have = new Set(input.existing);
  const eventMs = storedEventTimeMs(input.record, input.at);
  const create: DeliveryRetryEntry[] = [];
  const unavailable: (DeliveryRetryEntry & { readonly reason: string })[] = [];
  const seen = new Set<DestinationKey>();

  for (const history of input.record.destinationHistory) {
    if (have.has(history.destination) || seen.has(history.destination)) continue;
    if (SETTLED_STATES.includes(history.status)) continue;
    seen.add(history.destination);

    const found = input.lookup(history.destination);
    const platform = found.platform ?? UNKNOWN_PLATFORM;
    const entry: DeliveryRetryEntry = {
      tenantId: input.record.tenantId,
      eventId: input.record.eventId,
      destination: history.destination,
      platform,
      attempts: history.attempts.filter((attempt) => attempt.outcome === "retryable_failure")
        .length,
      eventTimestamp: new Date(eventMs),
      windowExpiresAt: new Date(windowExpiresAtMs(platform, eventMs)),
      nextRetryAt: input.at,
      lastError: null,
    };
    if (found.kind === "available") create.push(entry);
    else unavailable.push({ ...entry, reason: found.reason });
  }
  return { create, unavailable };
}

/** The platform written on a terminal row for a destination the registry no longer knows. */
const UNKNOWN_PLATFORM = "unknown";

/**
 * When the first durable retry of a delivery whose first round failed transiently (or was deferred by an
 * open circuit / empty bucket) should run, within the vendor window. `attempts` is what the row then holds:
 * a failed vendor round counts, a deferral without a vendor call does not.
 */
export function planFirstRetry(input: {
  readonly envelope: EnrichedEnvelope;
  readonly destination: DestinationDefinition;
  readonly disposition: Extract<RetryDisposition, { kind: "transient" }>;
  readonly now: Date;
  readonly random?: () => number;
}): { readonly plan: NextRetry; readonly attempts: number } {
  const eventMs = eventTimeMs(input.envelope);
  const plan = planNextRetry({
    roundsFailed: 1,
    nowMs: input.now.getTime(),
    windowExpiresAtMs: windowExpiresAtMs(input.destination.platform, eventMs),
    ...(input.disposition.delayMs === undefined ? {} : { delayMs: input.disposition.delayMs }),
    ...(input.random === undefined ? {} : { random: input.random }),
  });
  return { plan, attempts: input.disposition.countsAsFailure ? 1 : 0 };
}
