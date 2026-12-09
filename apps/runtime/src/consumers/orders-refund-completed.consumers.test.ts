import { expect, it, vi } from "vitest";
import type { TransactionClient } from "@platform/db";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import {
  EventConsumer,
  InMemoryDeadLetterStore,
  InMemoryProcessedEventStore,
  RetryPolicy,
} from "@platform/messaging";
import {
  InMemoryOrderRefundRepository,
  OrdersRefundCompletedConsumer,
  RecordOrderRefund,
  type OrderRepository,
} from "@platform/orders";
import { buildRuntimeCore } from "../composition";
import { loadRuntimeConfig } from "../config";
import { buildOrdersRefundCompletedConsumerRuntimes } from "./orders-refund-completed.consumers";

it("builds the refund consumer with its atomic transaction envelope", () => {
  expect.hasAssertions();
  const core = buildRuntimeCore(
    loadRuntimeConfig({
      DATABASE_URL: "postgresql://lumo:***@localhost:5432/lumo",
      REDIS_URL: "redis://localhost:6379",
      AUTH_ISSUER_URL: "https://auth.morbeh.local",
      AUTH_JWKS_URL: "https://auth.morbeh.local/.well-known/jwks.json",
      APP_ENV: "local",
    }),
  );
  const runtimes = buildOrdersRefundCompletedConsumerRuntimes(core, core.metrics);
  expect(runtimes).toHaveLength(1);
  const runtime = runtimes[0]!;
  expect(runtime.topic).toBe("payments.refund.completed.v1");
  expect(runtime.consumerGroup).toBe("orders.refund-completed");
  const deps = (
    runtime as unknown as { deps: { unitOfWork?: unknown; handler: { handleAtomic?: unknown } } }
  ).deps;
  expect(deps.unitOfWork).toBeDefined();
  expect(typeof deps.handler.handleAtomic).toBe("function");
});

it("delivers through the real atomic handler with the same transaction as the inbox", async () => {
  expect.hasAssertions();
  const serializer = new InMemoryEventSerializer();
  const core = buildRuntimeCore(
    loadRuntimeConfig({
      DATABASE_URL: "postgresql://lumo:***@localhost:5432/lumo",
      REDIS_URL: "redis://localhost:6379",
      AUTH_ISSUER_URL: "https://auth.morbeh.local",
      AUTH_JWKS_URL: "https://auth.morbeh.local/.well-known/jwks.json",
      APP_ENV: "local",
    }),
  );
  const tx = {} as TransactionClient;
  const executeIn = vi.fn().mockResolvedValue({ ok: true, value: { recorded: true } });
  const handler = new OrdersRefundCompletedConsumer({
    recordOrderRefund: { executeIn } as unknown as RecordOrderRefund,
    logger: core.logger,
  });
  const store = new InMemoryProcessedEventStore();
  const marker = vi.fn((id: string, at: string, context?: unknown) =>
    store.recordIfNew(id, at, context),
  );
  const consumer = new EventConsumer(handler, {
    serializer,
    processedEvents: { has: (id) => store.has(id), recordIfNew: marker },
    deadLetters: new InMemoryDeadLetterStore(),
    retryPolicy: new RetryPolicy({
      maxAttempts: 1,
      baseDelayMs: 1,
      factor: 2,
      maxDelayMs: 1,
      jitter: () => 0,
    }),
    clock: core.clock,
    logger: core.logger,
    sleep: () => Promise.resolve(),
    unitOfWork: { run: (work) => work(tx) },
  });
  const serialized = serializer.serialize({
    messageId: "message-1",
    type: "payments.refund.completed",
    eventVersion: 1,
    aggregateId: "intent-1",
    aggregateType: "payment_intent",
    occurredAt: "2026-01-01T00:00:00.000Z",
    correlationId: "c",
    causationId: "c",
    tenantId: "tenant-1",
    metadata: {},
    payload: { orderRef: "order-1", amountMinor: 100, currency: "EGP", refundId: "refund-1" },
  });
  await consumer.consume({
    topic: "payments.refund.completed.v1",
    key: "intent-1",
    value: serialized.data,
    headers: {
      type: serialized.type,
      eventVersion: String(serialized.eventVersion),
      contentType: serialized.contentType,
    },
  });
  expect(executeIn).toHaveBeenCalledOnce();
  expect(executeIn.mock.calls[0]?.[1]).toBe(tx);
  expect(marker.mock.calls[0]?.[2]).toBe(tx);
  expect(await store.has("message-1")).toBe(true);
});

it("deduplicates concurrent and distinct deliveries while preserving equal-amount refunds and legacy acknowledgements", async () => {
  expect.hasAssertions();
  const serializer = new InMemoryEventSerializer();
  const core = buildRuntimeCore(
    loadRuntimeConfig({
      DATABASE_URL: "postgresql://lumo:***@localhost:5432/lumo",
      REDIS_URL: "redis://localhost:6379",
      AUTH_ISSUER_URL: "https://auth.morbeh.local",
      AUTH_JWKS_URL: "https://auth.morbeh.local/.well-known/jwks.json",
      APP_ENV: "local",
    }),
  );
  const orderId = "00000000-0000-4000-8000-000000000001";
  const refunds = new InMemoryOrderRefundRepository();
  let sequence = 10;
  const uow = {
    run: <T>(work: (tx: TransactionClient) => Promise<T>) => work({} as TransactionClient),
  };
  const recorder = new RecordOrderRefund({
    orders: {
      findById: () => Promise.resolve({ id: { toString: () => orderId }, currency: "EGP" }),
    } as unknown as OrderRepository,
    refunds,
    unitOfWork: uow,
    idGenerator: {
      generate: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
    },
  });
  const marker = new InMemoryProcessedEventStore();
  const dlq = new InMemoryDeadLetterStore();
  const consumer = new EventConsumer(
    new OrdersRefundCompletedConsumer({ recordOrderRefund: recorder, logger: core.logger }),
    {
      serializer,
      processedEvents: marker,
      deadLetters: dlq,
      retryPolicy: new RetryPolicy({
        maxAttempts: 1,
        baseDelayMs: 1,
        factor: 2,
        maxDelayMs: 1,
        jitter: () => 0,
      }),
      clock: core.clock,
      logger: core.logger,
      sleep: () => Promise.resolve(),
      unitOfWork: uow,
    },
  );
  const message = (messageId: string, refundId?: string) => {
    const serialized = serializer.serialize({
      messageId,
      type: "payments.refund.completed",
      eventVersion: 1,
      aggregateId: "00000000-0000-4000-8000-000000000002",
      aggregateType: "payment_intent",
      occurredAt: "2026-01-01T00:00:00.000Z",
      correlationId: "c",
      causationId: "c",
      tenantId: "tenant",
      metadata: {},
      payload: {
        orderRef: orderId,
        amountMinor: 100,
        currency: "EGP",
        ...(refundId ? { refundId } : {}),
      },
    });
    return {
      topic: "payments.refund.completed.v1",
      key: "intent",
      value: serialized.data,
      headers: {
        type: serialized.type,
        eventVersion: String(serialized.eventVersion),
        contentType: serialized.contentType,
      },
    };
  };
  const first = "00000000-0000-4000-8000-000000000003";
  await Promise.all([
    consumer.consume(message("m1", first)),
    consumer.consume(message("m1", first)),
  ]);
  expect(await refunds.listByOrder("tenant", orderId)).toHaveLength(1);
  expect(await marker.has("m1")).toBe(true);
  await consumer.consume(message("m2", first));
  expect(await refunds.listByOrder("tenant", orderId)).toHaveLength(1);
  expect(await marker.has("m2")).toBe(true);
  await consumer.consume(message("m3", "00000000-0000-4000-8000-000000000004"));
  expect(await refunds.listByOrder("tenant", orderId)).toHaveLength(2);
  await consumer.consume(message("legacy"));
  expect(await marker.has("legacy")).toBe(true);
  expect(await refunds.listByOrder("tenant", orderId)).toHaveLength(2);
  expect(dlq.snapshot()).toHaveLength(0);
});
