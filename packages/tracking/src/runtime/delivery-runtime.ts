/**
 * Recording delivery runtime (M6.1, M6.3).
 *
 * M5 built the immutable `EventRecord` and a replay engine that reads it, but nothing in the
 * delivery path ever wrote one — replay was correct against contracts and empty against production.
 * This module closes that gap: it is the single path by which an event reaches a vendor, and it
 * cannot reach one without leaving a record behind.
 *
 * ## The ordering that matters
 *
 * ```
 * receive → normalize → map → business payload → payload hash → APPEND RECORD → deliver
 *         → append delivery result → append retry history → append final status
 * ```
 *
 * The record is appended **before** the first vendor call, not after. If it were written
 * afterwards, a crash between the vendor accepting an event and the write landing would leave an
 * event that really was delivered with no record that it ever existed: unreplayable, unauditable,
 * and — worst of all — invisible, because nothing would remain to indicate anything was missing.
 * Writing first inverts the failure mode into a record stuck at `pending`, which is a *visible*
 * anomaly an operator can find and reconcile.
 *
 * ## Why mapping moved out of `deliver`
 *
 * The payload must exist before the record is appended, and the recorded bytes must be the
 * transmitted bytes. So the Map phase runs here via `renderPayload`, and the result is handed to
 * `deliver` rather than re-derived inside it. Re-mapping at transmission time would allow the
 * stored payload and the sent payload to diverge — the record would then describe an event that
 * never happened, which is worse than no record at all.
 *
 * ## Append-only
 *
 * Nothing here updates. The initial state is written with `append`; every subsequent fact is added
 * with `appendHistory`. `EventRecordWriterPort` has no `update` method, so this is structural
 * rather than a convention this module happens to follow.
 */

import {
  deadLetterDelivery,
  deliver,
  renderPayload,
  type DeliveryDeps,
  type DeliveryResult,
} from "../delivery/delivery-pipeline";
import type {
  DestinationDefinition,
  DestinationKey,
  DestinationRegistryPort,
} from "../delivery/destination";
import { toRoutingContext } from "../delivery/destination";
import type { RoutingDecision } from "../delivery/router";
import {
  INITIAL_CIRCUIT,
  initialRateLimit,
  type CircuitState,
  type RateLimitState,
} from "../delivery/resilience";
import type { EnrichedEnvelope } from "../envelope/envelope";
import type { IdentityContext } from "../envelope/identity-context";
import type { HashPort } from "../ids/dedup-id";
import { hashIdentity } from "../pipeline/hashing";
import { normalizeIdentity } from "../pipeline/normalization";
import { platformMatchKeys, type PlatformMatchKeys } from "../pipeline/platform-identity";
import { withProfileKeys, type ProfileMatchKeys } from "../profile/profile-identity";
import { MATCH_PLATFORM_OF } from "../delivery/vendor-event-names";
import type { AttributionSnapshot } from "../pipeline/attribution";
import {
  buildEventRecord,
  buildPendingEntry,
  buildRetryHistory,
  toDeliveryState,
} from "../inspector/record-delivery";
import {
  currentVersions,
  deriveEventState,
  type DestinationHistoryEntry,
  type EventRecord,
  type EventRecordWriterPort,
  type ProcessingVersions,
  type RetryHistoryEntry,
  type StageHistoryEntry,
} from "../inspector/event-record";
import {
  buildIntent,
  dispositionOf,
  INITIAL_INTENT_LEASE_MS,
  planFirstRetry,
  storableError,
  type DeliveryRetryEntry,
  type DeliveryRetryQueuePort,
  type SettledUnavailable,
  type StoredDestinationLookup,
} from "./delivery-retry";

/**
 * The runtime's phases, exported as data so the order is asserted by tests rather than only
 * described here. A phase inserted between `payload_hash` and `append_record` — or worse, after
 * `deliver` — would break the "no event leaves without a record" guarantee, and the test catches it.
 */
export const DELIVERY_PHASES = [
  "receive",
  "normalize",
  "map",
  "business_payload",
  "payload_hash",
  "append_record",
  "deliver",
  "append_delivery_result",
  "append_retry_history",
  "append_final_status",
] as const;

export type DeliveryPhase = (typeof DELIVERY_PHASES)[number];

/**
 * Resolves the registry versions in force for a destination and mapping profile.
 *
 * Pinned onto the record so a replay six months later can prove which configuration produced the
 * stored bytes. Mandatory: a record with unknown provenance cannot support a forensic replay, and
 * defaulting the versions to zero would fabricate provenance rather than admit its absence.
 */
export interface VersionResolverPort {
  destinationVersion(key: DestinationKey): number;
  mappingVersion(mappingProfileKey: string): number;
  /** The routing rule set in force, when one is configured. */
  ruleSet(): { readonly id: string; readonly version: number } | null;
}

/**
 * Per-destination circuit-breaker and rate-limiter state.
 *
 * This is genuine runtime state, not a test seam: `deliver` is a pure state transition that takes
 * the current state and returns the next, so something must hold it between events. Held per
 * process — see {@link InMemoryDestinationState} for the scaling consequence.
 */
export interface DestinationRuntimeState {
  readonly circuit: CircuitState;
  readonly rateLimit: RateLimitState;
}

export interface DestinationStatePort {
  /**
   * Current state for a destination, seeded on first use. The definition is required because a
   * token bucket cannot be seeded without knowing its burst size — seeding it empty would rate-limit
   * the first event against every freshly registered destination.
   */
  get(destination: DestinationDefinition, nowMs: number): DestinationRuntimeState;
  set(key: DestinationKey, state: DestinationRuntimeState): void;
}

/**
 * Process-local destination state.
 *
 * **Known limitation, recorded rather than hidden:** the token bucket and circuit breaker are
 * per-process, so N horizontally scaled delivery workers will over-send by up to a factor of N
 * against a vendor quota, and each worker trips its breaker independently. Correcting this needs a
 * shared bucket (Redis) behind this same port — the port exists so that change is a wiring change,
 * not a rewrite.
 */
export class InMemoryDestinationState implements DestinationStatePort {
  private readonly state = new Map<DestinationKey, DestinationRuntimeState>();

  get(destination: DestinationDefinition, nowMs: number): DestinationRuntimeState {
    const existing = this.state.get(destination.key);
    if (existing !== undefined) return existing;

    return {
      circuit: INITIAL_CIRCUIT,
      // A destination with no rate-limit descriptor never consults this bucket, so the seed value
      // is inert rather than restrictive.
      rateLimit:
        destination.rateLimit === undefined
          ? { tokens: 0, lastRefillMs: nowMs }
          : initialRateLimit(destination.rateLimit, nowMs),
    };
  }

  set(key: DestinationKey, state: DestinationRuntimeState): void {
    this.state.set(key, state);
  }
}

/** Every collaborator the runtime needs. All mandatory — see the module note in `wire`. */
export interface RecordingRuntimeDeps {
  readonly delivery: DeliveryDeps;
  readonly records: EventRecordWriterPort;
  readonly hasher: HashPort;
  readonly versions: VersionResolverPort;
  readonly destinationState: DestinationStatePort;
  readonly clock: { now(): Date };
  /** Default country used to normalize a national phone number. Omitted ⇒ such numbers are dropped. */
  readonly defaultCountryCode?: string;
  /**
   * Durable retry (P1-D2). When present, a delivery whose in-process tries ran out on a failure the
   * vendor may recover from — or that an open circuit / empty bucket deferred — is parked here for the
   * worker's sweeper instead of being dead-lettered, and is retried inside the vendor's window. Absent
   * means the behaviour from before P1-D2 (an exhausted delivery is dead-lettered).
   */
  readonly retryQueue?: DeliveryRetryQueuePort;
  /**
   * The registry as it is now, for a duplicate append only: a destination found in the STORED record that today's
   * routing no longer reaches is looked up here. Still enabled => it gets a row and is sent from its stored
   * payload; disabled, retired or unknown => its stored work is settled as unavailable. Absent => only
   * destinations routed right now count as available.
   */
  readonly destinations?: Pick<DestinationRegistryPort, "resolve">;
  /** Jitter source for the first durable retry slot; absent means the exact schedule. */
  readonly random?: () => number;
  /**
   * Mints the lease token under which this send holds its intent rows (B1/B4). Random per event; injectable so a
   * test can name it. Default: a fresh `crypto.randomUUID()`.
   */
  readonly newLeaseToken?: () => string;
  /** How long this send holds its intent rows before the sweeper may take them. Default: ten minutes. */
  readonly intentLeaseMs?: number;
}

export interface ReceiveEventInput {
  readonly envelope: EnrichedEnvelope;
  /** The routing decision, produced by `route()` before the event enters this runtime. */
  readonly routing: RoutingDecision;
  readonly attribution?: AttributionSnapshot;
  readonly identityConfidence?: number;
  /**
   * Match keys the visitor profile holds (P1-D4), per platform. They fill what the event's own identity block did
   * not provide — an event's own value always wins — so a server event with no email or phone of its own still
   * leaves with the hashes of the visitor's earlier events.
   */
  readonly profileMatchKeys?: ProfileMatchKeys;
}

export interface ReceiveEventOutput {
  /** The record as finally persisted — the same value a subsequent read must return. */
  readonly record: EventRecord;
  readonly results: readonly {
    readonly destination: DestinationKey;
    readonly result: DeliveryResult;
  }[];
  /** Destinations whose payload could not be rendered, so they were never attempted. */
  readonly renderFailures: readonly {
    readonly destination: DestinationKey;
    readonly detail: string;
  }[];
  /**
   * Set when the record already existed (a redelivered message whose first attempt crashed or lost its
   * acknowledgement): nothing was sent here — every unsettled destination is a durable intent row the sweeper
   * resumes — so `results` is empty and `record` is the stored one. `backfilled` counts rows created for a legacy
   * record that had none. `settledUnavailable` (only when above zero) counts stored destinations that could no
   * longer be sent to and were durably settled as dead-lettered instead.
   */
  readonly duplicate?: { readonly backfilled: number; readonly settledUnavailable?: number };
}

function stage(
  name: StageHistoryEntry["stage"],
  at: string,
  status: StageHistoryEntry["status"] = "completed",
  detail?: string,
): StageHistoryEntry {
  return { stage: name, status, at, ...(detail === undefined ? {} : { detail }) };
}

/**
 * Normalizes and hashes the identity block.
 *
 * Normalization must precede hashing — hashing a dirty value destroys every chance of a match and
 * the damage is undetectable downstream, since a hash of `" Bob@Example.com "` is a perfectly
 * well-formed hash of the wrong thing. An already-hashed block is passed through untouched rather
 * than re-hashed; `hashIdentity` would throw `DoubleHashError`, and catching that to continue would
 * be indistinguishable from not checking at all.
 */
async function prepareIdentity(
  identity: IdentityContext,
  hasher: HashPort,
  defaultCountryCode?: string,
): Promise<{ readonly identity: IdentityContext; readonly normalized: IdentityContext | null }> {
  if (identity.hashStatus !== "raw") return { identity, normalized: null };

  const normalized = normalizeIdentity(
    identity,
    defaultCountryCode === undefined ? {} : { defaultCountryCode },
  );
  return { identity: await hashIdentity(normalized, hasher), normalized };
}

/**
 * Runs one event through the full recording pipeline.
 *
 * Returns the persisted record. Throws only if the record store itself fails: a store that cannot
 * accept the record must stop delivery, because proceeding would transmit an event we have already
 * established we cannot account for.
 */
export async function receiveAndDeliver(
  deps: RecordingRuntimeDeps,
  input: ReceiveEventInput,
): Promise<ReceiveEventOutput> {
  const at = deps.clock.now().toISOString();
  const stages: StageHistoryEntry[] = [stage("capture", at)];

  // --- Phase: normalize (+ PII hashing, which must happen before mapping) ---
  const rawIdentity = input.envelope.context.identity;
  let envelope = input.envelope;
  // The normalized **raw** identity, kept only to derive each vendor destination's own match keys
  // (each platform hashes differently). It never leaves this function: the record and the
  // `isForwardable` guard keep seeing the shared hashed identity. Null when the block arrived
  // already hashed — there is nothing left to re-derive per platform from a digest.
  let normalizedIdentity: IdentityContext | null = null;

  if (rawIdentity !== undefined) {
    const prepared = await prepareIdentity(rawIdentity, deps.hasher, deps.defaultCountryCode);
    const identity = prepared.identity;
    normalizedIdentity = prepared.normalized;
    envelope = {
      ...input.envelope,
      context: { ...input.envelope.context, identity },
    };
    stages.push(stage("normalize", at));
    stages.push(
      stage(
        "pii_hashing",
        at,
        identity.hashStatus === "sha256" ? "completed" : "skipped",
        `hashStatus=${identity.hashStatus ?? "unset"}`,
      ),
    );
  } else {
    stages.push(stage("normalize", at, "skipped", "no identity block"));
  }

  stages.push(stage("destination_routing", at, input.routing.degraded ? "failed" : "completed"));

  // --- Phases: map → business payload → payload hash ---
  const routingContext = toRoutingContext(envelope);
  const pending: DestinationHistoryEntry[] = [];
  const prepared: {
    destination: DestinationDefinition;
    payload: Readonly<Record<string, unknown>>;
  }[] = [];
  const renderFailures: { destination: DestinationKey; detail: string }[] = [];

  // Match keys per destination platform, computed once per builder and reused when two routed
  // destinations share one.
  const keysByBuilder = new Map<string, PlatformMatchKeys>();

  for (const routed of input.routing.routed) {
    const builderKey = routed.destination.builderKey;
    let extras: { envelope: EnrichedEnvelope; keys: PlatformMatchKeys; nowMs: number } | undefined;

    if (builderKey !== undefined) {
      let keys = keysByBuilder.get(builderKey);
      if (keys === undefined) {
        const platform = MATCH_PLATFORM_OF[builderKey];
        const own =
          normalizedIdentity === null
            ? {}
            : await platformMatchKeys(platform, normalizedIdentity, deps.hasher);
        keys = withProfileKeys(own, input.profileMatchKeys?.[platform]);
        keysByBuilder.set(builderKey, keys);
      }
      extras = { envelope, keys, nowMs: deps.clock.now().getTime() };
    }

    const rendered = renderPayload(deps.delivery, routed.destination, routingContext, extras);

    if (!rendered.ok) {
      // A destination whose payload cannot be built is recorded as blocked, not dropped silently.
      renderFailures.push({ destination: routed.destination.key, detail: rendered.failure.detail });
      pending.push({
        destination: routed.destination.key,
        destinationVersion: deps.versions.destinationVersion(routed.destination.key),
        mappingKey: routed.destination.mappingProfileKey,
        mappingVersion: deps.versions.mappingVersion(routed.destination.mappingProfileKey),
        renderedPayload: {},
        status: "blocked",
        attempts: [
          {
            attempt: 1,
            at,
            outcome: "blocked",
            error: `${rendered.failure.gate}: ${rendered.failure.detail}`,
          },
        ],
        firstAttemptAt: at,
        lastAttemptAt: at,
      });
      continue;
    }

    // `buildPendingEntry` strips transport metadata and digests the result, in that order.
    const entry = await buildPendingEntry(
      {
        destination: routed.destination,
        destinationVersion: deps.versions.destinationVersion(routed.destination.key),
        mappingKey: routed.destination.mappingProfileKey,
        mappingVersion: deps.versions.mappingVersion(routed.destination.mappingProfileKey),
        renderedPayload: rendered.payload,
      },
      deps.hasher,
    );

    pending.push(entry);
    // The *stored* payload is what gets transmitted — not `rendered.payload`. They differ whenever
    // the mapper emitted a transport key, and transmitting the unstripped version would send bytes
    // whose digest does not match the record.
    prepared.push({ destination: routed.destination, payload: entry.renderedPayload });
  }

  stages.push(stage("platform_mapping", at, renderFailures.length === 0 ? "completed" : "failed"));
  stages.push(stage("destination_formatting", at));

  const ruleSet = deps.versions.ruleSet();
  const versions: ProcessingVersions = currentVersions(ruleSet ?? undefined);

  // --- Phase: append record (BEFORE any vendor call) ---
  const initial = buildEventRecord({
    envelope,
    stageHistory: stages,
    destinationEntries: pending,
    versions,
    at,
    ...(input.attribution === undefined ? {} : { attribution: input.attribution }),
    ...(input.identityConfidence === undefined
      ? {}
      : { identityConfidence: input.identityConfidence }),
    exclusions: input.routing.excluded.map((excluded) => ({
      destination: excluded.key,
      reason: excluded.reason.code,
    })),
  });

  // With a durable queue the record and one intent row per routed destination are written in ONE transaction, the
  // rows leased to this send. Whatever goes wrong after this line — a crash, a thrown error, a lost ack — leaves due
  // rows for the sweeper; a redelivery that finds the record already there resumes through them instead of resending.
  const leaseToken = (deps.newLeaseToken ?? defaultLeaseToken)();
  if (deps.retryQueue !== undefined) {
    const appendedAt = deps.clock.now();
    const intents: DeliveryRetryEntry[] = prepared.map(({ destination }) =>
      buildIntent({
        envelope,
        destination,
        now: appendedAt,
        leaseMs: deps.intentLeaseMs ?? INITIAL_INTENT_LEASE_MS,
      }),
    );
    const appended = await deps.retryQueue.appendWithIntents({
      record: initial,
      intents,
      leaseToken,
      at: appendedAt,
      lookup: storedDestinationLookup(deps, prepared),
    });
    if (appended.kind === "duplicate") {
      const settled = await recordUnavailable(deps, appended.record, appended.unavailable);
      return {
        record: settled,
        results: [],
        renderFailures,
        duplicate: {
          backfilled: appended.backfilled,
          ...(appended.unavailable.length === 0
            ? {}
            : { settledUnavailable: appended.unavailable.length }),
        },
      };
    }
  } else {
    await deps.records.append(initial);
  }

  // --- Phase: deliver ---
  const results: { destination: DestinationKey; result: DeliveryResult }[] = [];
  const finalEntries: DestinationHistoryEntry[] = [];
  // With a retry queue to park into, `deliver` leaves an exhausted transient failure for this function
  // to park (it writes no dead letter). Set here, where the queue is known, so the two can never
  // disagree: deferring with nowhere to park would lose the event.
  const delivery: DeliveryDeps =
    deps.retryQueue === undefined
      ? deps.delivery
      : { ...deps.delivery, deferTransientFailures: true };

  for (const { destination, payload } of prepared) {
    const state = deps.destinationState.get(destination, deps.clock.now().getTime());
    const pendingEntry = pending.find((entry) => entry.destination === destination.key);
    const base: DestinationHistoryEntry = pendingEntry ?? {
      destination: destination.key,
      destinationVersion: deps.versions.destinationVersion(destination.key),
      mappingKey: destination.mappingProfileKey,
      mappingVersion: deps.versions.mappingVersion(destination.mappingProfileKey),
      renderedPayload: payload,
      status: "pending",
      attempts: [],
    };

    let result: DeliveryResult;
    try {
      result = await deliver(delivery, {
        envelope,
        destination,
        routingContext,
        circuit: state.circuit,
        rateLimit: state.rateLimit,
        renderedPayload: payload,
      });
    } catch (cause) {
      // Without a durable queue nothing can resume this destination: the error is the caller's, as before.
      if (deps.retryQueue === undefined) throw cause;
      // With one, the destination's intent row is still held and due: say so, move to the next destination
      // (a failure partway must not abandon the later ones), and let the sweeper send this one.
      const failedAt = deps.clock.now();
      await deferAfterError(deps, { envelope, destination, leaseToken, now: failedAt });
      finalEntries.push({
        ...base,
        status: "retrying",
        attempts: [
          {
            attempt: 1,
            at: failedAt.toISOString(),
            outcome: "retryable_failure",
            error: "delivery error before the vendor answered",
          },
        ],
        firstAttemptAt: at,
        lastAttemptAt: failedAt.toISOString(),
      });
      continue;
    }

    deps.destinationState.set(destination.key, {
      circuit: result.circuit,
      rateLimit: result.rateLimit,
    });
    results.push({ destination: destination.key, result });

    // --- Phases: append delivery result + retry history ---
    const completedAt = deps.clock.now().toISOString();

    const parked = await settleIntent(deps, {
      envelope,
      destination,
      payload,
      result,
      leaseToken,
      now: deps.clock.now(),
    });

    finalEntries.push({
      ...base,
      // A parked delivery is not a failure yet: it is `retrying` until the sweeper settles it.
      status: parked ? "retrying" : toDeliveryState(result.outcome),
      attempts: parked
        ? markRetryable(buildRetryHistory(result, completedAt))
        : buildRetryHistory(result, completedAt),
      firstAttemptAt: at,
      lastAttemptAt: completedAt,
    });
  }

  // --- Phase: append final status ---
  const finishedAt = deps.clock.now().toISOString();
  const blockedEntries = pending.filter((entry) => entry.status === "blocked");
  const excludedEntries = initial.destinationHistory.filter((entry) => entry.status === "excluded");
  const history = [...finalEntries, ...blockedEntries, ...excludedEntries];
  const state = deriveEventState(history);

  const deliveryStage = stage(
    "delivery",
    finishedAt,
    results.some((r) => r.result.outcome.status === "delivered") ? "completed" : "failed",
  );
  const retryStage = stage(
    "retry",
    finishedAt,
    finalEntries.some((entry) => entry.status === "dead_lettered") ? "failed" : "completed",
  );

  await deps.records.appendHistory({
    eventId: initial.eventId,
    tenantId: initial.tenantId,
    stages: [deliveryStage, retryStage],
    destinations: finalEntries,
    state,
    at: finishedAt,
  });

  return {
    record: {
      ...initial,
      stageHistory: [...stages, deliveryStage, retryStage],
      destinationHistory: history,
      state,
      updatedAt: finishedAt,
    },
    results,
    renderFailures,
  };
}

/** The last attempt of a parked delivery was a retryable failure, not a permanent one. */
function markRetryable(attempts: readonly RetryHistoryEntry[]): readonly RetryHistoryEntry[] {
  return attempts.map((attempt, index) =>
    index === attempts.length - 1 && attempt.outcome === "permanent_failure"
      ? { ...attempt, outcome: "retryable_failure" }
      : attempt,
  );
}

/**
 * What a duplicate append may assume about a destination found in the stored record: routed right now means
 * enabled (the router only routes enabled ones); otherwise the registry as it is - enabled means sendable from the
 * stored payload, disabled or gone means unavailable.
 */
function storedDestinationLookup(
  deps: RecordingRuntimeDeps,
  prepared: readonly { readonly destination: DestinationDefinition }[],
): StoredDestinationLookup {
  return (key) => {
    const routed = prepared.find((item) => item.destination.key === key);
    if (routed !== undefined) return { kind: "available", platform: routed.destination.platform };
    const found = deps.destinations?.resolve(key) ?? null;
    if (found === null) return { kind: "unavailable", reason: "destination_unavailable: removed" };
    return found.enabled
      ? { kind: "available", platform: found.platform }
      : {
          kind: "unavailable",
          reason: "destination_unavailable: disabled",
          platform: found.platform,
        };
  };
}

/**
 * The queue settled these stored destinations as unavailable (durable, in the append's transaction); this adds the
 * matching line to the event record's history so the inspector does not show them pending forever. Best effort and
 * append-only, like the sweeper's settlement: the queue row is the settlement, a failure here changes nothing.
 */
async function recordUnavailable(
  deps: RecordingRuntimeDeps,
  stored: EventRecord,
  unavailable: readonly SettledUnavailable[],
): Promise<EventRecord> {
  if (unavailable.length === 0) return stored;
  const at = deps.clock.now().toISOString();
  const updated: DestinationHistoryEntry[] = [];
  for (const { destination, reason } of unavailable) {
    const history = stored.destinationHistory.find((item) => item.destination === destination);
    if (history === undefined) continue;
    updated.push({
      ...history,
      status: "dead_lettered",
      attempts: [
        ...history.attempts,
        {
          attempt: history.attempts.length + 1,
          at,
          outcome: "permanent_failure",
          error: storableError(reason),
        },
      ],
      firstAttemptAt: history.firstAttemptAt ?? at,
      lastAttemptAt: at,
    });
  }
  if (updated.length === 0) return stored;
  const merged = stored.destinationHistory.map(
    (item) => updated.find((entry) => entry.destination === item.destination) ?? item,
  );
  const state = deriveEventState(merged);
  try {
    await deps.records.appendHistory({
      eventId: stored.eventId,
      tenantId: stored.tenantId,
      stages: [
        {
          stage: "retry",
          status: "failed",
          at,
          detail: `durable retry: ${storableError(unavailable[0]?.reason ?? "destination_unavailable")}`,
        },
      ],
      destinations: updated,
      state,
      at,
    });
  } catch {
    // The queue rows are the settlement; a missing bookkeeping line must not fail the acknowledgement.
    return stored;
  }
  return { ...stored, destinationHistory: merged, state, updatedAt: at };
}

function defaultLeaseToken(): string {
  return globalThis.crypto.randomUUID();
}

/**
 * Settles this send's own intent row from what `deliver` returned (B1): delivered / permanently refused /
 * rescheduled for the sweeper. Returns whether the destination is left `retrying`.
 *
 * Every queue call here is fenced by the lease token and best-effort: if one fails or finds the token changed
 * (the lease ran out and a sweeper owns the row now) the row simply stays as the queue has it — still pending and
 * due — and the sweeper settles it. Nothing a failed settlement does can lose the delivery; the worst case is one
 * resend of an event the vendor deduplicates on its `event_id`.
 */
async function settleIntent(
  deps: RecordingRuntimeDeps,
  input: {
    readonly envelope: EnrichedEnvelope;
    readonly destination: DestinationDefinition;
    readonly payload: Readonly<Record<string, unknown>>;
    readonly result: DeliveryResult;
    readonly leaseToken: string;
    readonly now: Date;
  },
): Promise<boolean> {
  const queue = deps.retryQueue;
  if (queue === undefined) return false;

  const { outcome } = input.result;
  const key = {
    tenantId: input.envelope.tenancy.tenantId,
    eventId: input.envelope.eventId,
    destination: input.destination.key,
  };
  const disposition = dispositionOf(outcome);

  try {
    switch (disposition.kind) {
      case "done":
        await queue.markDelivered(key, input.leaseToken, input.now);
        return false;
      case "permanent":
        await queue.markDeadLettered(
          key,
          input.leaseToken,
          storableError(disposition.reason),
          input.now,
        );
        return false;
      case "transient": {
        const { plan, attempts } = planFirstRetry({
          envelope: input.envelope,
          destination: input.destination,
          disposition,
          now: input.now,
          ...(deps.random === undefined ? {} : { random: deps.random }),
        });
        if (plan.kind === "retry") {
          await queue.reschedule(
            key,
            input.leaseToken,
            {
              attempts,
              nextRetryAt: new Date(plan.atMs),
              lastError: storableError(disposition.error),
            },
            input.now,
          );
          return true;
        }
        // The vendor window leaves no useful moment: end the row, and keep the payload where an operator finds it.
        await queue.markDeadLettered(
          key,
          input.leaseToken,
          storableError(`window_closed: ${disposition.error}`),
          input.now,
        );
        if (outcome.status === "dead_lettered") {
          await deadLetterDelivery(deps.delivery.deadLetters, {
            envelope: input.envelope,
            destination: input.destination.key,
            payload: input.payload,
            attempts: outcome.attempts,
            error: storableError(outcome.error),
            failedAt: input.now.toISOString(),
          });
        }
        return false;
      }
    }
  } catch {
    // The queue could not be written: the row is still pending and leased, so the sweeper takes it when the
    // lease ends. A transient outcome stays `retrying`; the others are what `deliver` said they were.
    return disposition.kind === "transient";
  }
}

/**
 * `deliver` threw (e.g. the idempotency store was unreachable) before it could answer. The intent row is still
 * ours and still pending; bring its due time forward from the end of the lease to the first retry slot so the
 * sweeper does not wait ten minutes. If even that write fails the lease simply runs out.
 */
async function deferAfterError(
  deps: RecordingRuntimeDeps,
  input: {
    readonly envelope: EnrichedEnvelope;
    readonly destination: DestinationDefinition;
    readonly leaseToken: string;
    readonly now: Date;
  },
): Promise<void> {
  const queue = deps.retryQueue;
  if (queue === undefined) return;
  const { plan } = planFirstRetry({
    envelope: input.envelope,
    destination: input.destination,
    disposition: { kind: "transient", error: "delivery_error", countsAsFailure: true },
    now: input.now,
    ...(deps.random === undefined ? {} : { random: deps.random }),
  });
  if (plan.kind !== "retry") return;
  try {
    await queue.reschedule(
      {
        tenantId: input.envelope.tenancy.tenantId,
        eventId: input.envelope.eventId,
        destination: input.destination.key,
      },
      input.leaseToken,
      { attempts: 1, nextRetryAt: new Date(plan.atMs), lastError: "delivery_error" },
      input.now,
    );
  } catch {
    // left to the lease
  }
}
