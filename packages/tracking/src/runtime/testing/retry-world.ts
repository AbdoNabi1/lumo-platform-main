/**
 * A scripted world for the durable-retry tests (P1-D2, review findings B1/B2/B4): in-memory ports with the real
 * contracts (record store with revisions, queue with leases and fencing, a processed store that really remembers
 * keys), a scripted vendor transport, and a clock the test moves. Nothing here touches a network or a database.
 */

import { createHash } from "node:crypto";

import { RetryPolicy } from "@platform/messaging";

import { HttpJsonAdapter, type HttpTransportPort } from "../../delivery/adapters";
import type { DeliveryDeps } from "../../delivery/delivery-pipeline";
import type { DestinationDefinition, DestinationRegistryPort } from "../../delivery/destination";
import type { MappingProfile } from "../../delivery/mapping";
import { STANDARD_RETRY } from "../../delivery/platform-profiles";
import type { RoutingDecision } from "../../delivery/router";
import type { EnrichedEnvelope } from "../../envelope/envelope";
import type { HashPort } from "../../ids/dedup-id";
import type {
  DestinationHistoryEntry,
  EventRecord,
  StageHistoryEntry,
} from "../../inspector/event-record";
import { sweepDeliveryRetries, type RetryTenantRuntime } from "../delivery-retry-sweeper";
import {
  InMemoryDestinationState,
  receiveAndDeliver,
  type RecordingRuntimeDeps,
} from "../delivery-runtime";
import { InMemoryRetryQueue } from "./in-memory-retry-queue";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const EVENT_TIME_MS = 1764000000123;
export const T0 = EVENT_TIME_MS + 1_000;
export const EVENT_ID = "01919d1e-0000-7000-8000-000000000001";

export const hasher: HashPort = {
  sha256Hex: (s) => Promise.resolve(createHash("sha256").update(s, "utf8").digest("hex")),
};

export function envelope(eventId = EVENT_ID, tenantId = "t-1"): EnrichedEnvelope {
  return {
    eventId,
    eventName: "form_submitted",
    eventVersion: 1,
    dedupId: `lead_${eventId}`,
    timestamp: new Date(EVENT_TIME_MS).toISOString(),
    receivedAt: new Date(T0).toISOString(),
    eventTimestampMs: EVENT_TIME_MS,
    source: "server",
    environment: "production",
    consent: {
      analytics: true,
      marketing: true,
      personalization: true,
      grants: { ad_storage: true, ad_user_data: true, ad_personalization: true },
    },
    context: {
      page: { url: "https://clinic.example/offers" },
      identity: { email: "h-em", phone: "h-ph", hashStatus: "sha256" },
      technical: { clientIpAddress: "203.0.113.7", clientUserAgent: "Mozilla/5.0 (test)" },
      attribution: {
        meta: { fbp: "fb.1.1764000000000.123456789" },
        browserIds: { gaClientId: "111111111.1764000000" },
      },
    },
    properties: {},
    tenancy: { tenantId },
  };
}

export function destination(
  key: string,
  platform: string,
  builderKey: DestinationDefinition["builderKey"],
  target: string,
  url: string,
): DestinationDefinition {
  return {
    key,
    platform,
    transport: "http_json",
    channel: "server",
    consentPurpose: "marketing",
    mappingProfileKey: `${key}.stub`,
    endpoint: {
      url,
      method: "POST",
      credentialRef: `conn://t-1/${platform}`,
      auth: { kind: "query", param: "access_token" },
      timeoutMs: 5_000,
    },
    retry: STANDARD_RETRY,
    enabled: true,
    builderKey,
    vendorTarget: { id: target },
  };
}

export const META = destination(
  "meta.capi.shop",
  "meta",
  "meta.capi.v27",
  "123456789012345",
  "https://graph.facebook.com/v27.0/123456789012345/events",
);
export const GA4 = destination(
  "ga4.mp.shop",
  "ga4",
  "ga4.mp",
  "G-ABCD1234",
  "https://www.google-analytics.com/mp/collect?measurement_id=G-ABCD1234",
);

export interface Reply {
  readonly status: number;
  readonly error?: string;
  readonly body?: Record<string, unknown>;
}

export const FAIL_503: Reply = { status: 503 };

export interface WorldOptions {
  /** In-process attempts of the FIRST send (the sweeper always makes one). Default 2. */
  readonly maxAttempts?: number;
  /** How the credential lookup answers; default a fixed token. May throw / reject. */
  readonly credential?: (ref: string) => Promise<string | null>;
}

export function world(destinations: readonly DestinationDefinition[], options: WorldOptions = {}) {
  let nowMs = T0;
  const clock = { now: (): Date => new Date(nowMs) };
  const calls: { url: string; body: { data?: { event_id?: string }[] } }[] = [];
  const replies: Reply[] = [];
  const deadLetters: { messageId: string; error: string; attempts: number; value: Uint8Array }[] =
    [];
  const processedKeys: string[] = [];
  const store = new Map<string, EventRecord>();
  const histories: { stages?: readonly StageHistoryEntry[]; state: string }[] = [];
  /** Test hooks into the vendor call: how long it takes (the clock moves) and an optional gate to hold it. */
  const hooks: { advanceMs: number; beforeSend?: () => Promise<void> } = { advanceMs: 0 };
  /** The processed store throws on its next call (the inbox database blips). */
  const processedFailsOnce = { value: false };

  const http: HttpTransportPort = {
    send: async (input) => {
      calls.push({
        url: input.url,
        body: JSON.parse(input.body ?? "{}") as { data?: { event_id?: string }[] },
      });
      if (hooks.beforeSend !== undefined) await hooks.beforeSend();
      nowMs += hooks.advanceMs;
      const reply = replies.shift() ?? { status: 200 };
      return reply;
    },
  };
  const adapter = new HttpJsonAdapter({
    http,
    credentials: {
      resolve: options.credential ?? (() => Promise.resolve("s3cret-token")),
    },
    now: () => nowMs,
  });
  const delivery: DeliveryDeps = {
    adapters: { resolve: () => adapter },
    mappings: {
      resolve: (): MappingProfile => ({
        key: "stub",
        version: 1,
        destination: "stub",
        fields: [{ target: "event_name", source: "event.name" }],
      }),
      resolveVersion: (): null => null,
    },
    retryPolicy: new RetryPolicy({
      maxAttempts: options.maxAttempts ?? 2,
      baseDelayMs: 1,
      factor: 2,
      maxDelayMs: 4,
      jitter: () => 0,
    }),
    // Like the real store: a key seen once is a duplicate forever.
    processed: {
      recordIfNew: (key) => {
        if (processedFailsOnce.value) {
          processedFailsOnce.value = false;
          return Promise.reject(new Error("transient inbox DB unavailable"));
        }
        if (processedKeys.includes(key)) return Promise.resolve(false);
        processedKeys.push(key);
        return Promise.resolve(true);
      },
    },
    deadLetters: {
      add: (entry) => {
        deadLetters.push(entry);
        return Promise.resolve();
      },
    },
    sleep: () => Promise.resolve(),
    now: clock.now,
  };
  const destinationState = new InMemoryDestinationState();
  const records = {
    append: (record: EventRecord): Promise<void> => {
      store.set(`${record.tenantId}|${record.eventId}`, record);
      return Promise.resolve();
    },
    appendHistory: (input: {
      eventId: string;
      tenantId: string;
      stages?: readonly StageHistoryEntry[];
      destinations?: readonly DestinationHistoryEntry[];
      state: EventRecord["state"];
    }): Promise<void> => {
      const key = `${input.tenantId}|${input.eventId}`;
      const record = store.get(key)!;
      const merged = new Map(record.destinationHistory.map((e) => [e.destination, e]));
      for (const entry of input.destinations ?? []) merged.set(entry.destination, entry);
      store.set(key, {
        ...record,
        stageHistory: [...record.stageHistory, ...(input.stages ?? [])],
        destinationHistory: [...merged.values()],
        state: input.state,
      });
      histories.push({
        ...(input.stages === undefined ? {} : { stages: input.stages }),
        state: input.state,
      });
      return Promise.resolve();
    },
    get: (eventId: string, tenantId: string): Promise<EventRecord | null> =>
      Promise.resolve(store.get(`${tenantId}|${eventId}`) ?? null),
  };
  const queue = new InMemoryRetryQueue(store);

  const registry: DestinationRegistryPort = {
    resolve: (key) => destinations.find((d) => d.key === key) ?? null,
    resolveVersion: () => null,
    listActive: () => destinations,
  };
  const ingestDeps: RecordingRuntimeDeps = {
    delivery,
    records,
    hasher,
    versions: { destinationVersion: () => 1, mappingVersion: () => 1, ruleSet: () => null },
    destinationState,
    clock,
    retryQueue: queue,
    destinations: registry,
  };
  const routing: RoutingDecision = {
    routed: destinations.map((d) => ({ destination: d })),
    excluded: [],
    evaluation: {} as RoutingDecision["evaluation"],
    degraded: false,
  };
  const runtime: RetryTenantRuntime = {
    delivery,
    destinations: registry,
    destinationState,
    records,
  };
  const sweep = (overrides: Partial<Parameters<typeof sweepDeliveryRetries>[0]> = {}) =>
    sweepDeliveryRetries({
      queue,
      runtimeFor: () => Promise.resolve(runtime),
      clock,
      batchSize: 10,
      leaseMs: 10 * MINUTE,
      budgetMs: 5 * MINUTE,
      ...overrides,
    });
  return {
    calls,
    replies,
    deadLetters,
    store,
    histories,
    queue,
    ingestDeps,
    routing,
    sweep,
    hooks,
    processedFailsOnce,
    clock,
    nowMs: (): number => nowMs,
    setNow: (ms: number): void => {
      nowMs = ms;
    },
    runtime,
    ingest: (env = envelope(), deps: Partial<RecordingRuntimeDeps> = {}) =>
      receiveAndDeliver({ ...ingestDeps, ...deps }, { envelope: env, routing }),
  };
}

export type World = ReturnType<typeof world>;
