import { ConsumerSupervisor, KafkaMessageProducer, type SupervisedConsumer } from "@platform/kafka";
import type { DirectConsumer } from "@platform/messaging";
import { logger } from "@platform/utils";
import { loadRuntimeConfig, type RuntimeConfig } from "./config";
import {
  buildDeliveryRetrySweep,
  buildTrackingRetention,
  buildPaymentCapturedRuntime,
  buildRuntimeCore,
  buildTrackingIngestRuntime,
  type RuntimeCore,
} from "./composition";
import { buildDunningNotificationsConsumerRuntimes } from "./consumers/dunning-notifications.consumers";
import { buildFinanceSettlementConsumerRuntimes } from "./consumers/finance-settlement.consumers";
import {
  buildInventoryShipmentCommitConsumerRuntimes,
  buildOrderStockCleanup,
} from "./consumers/inventory-shipment-commit.consumers";
import {
  buildShipmentCommitReconciler,
  createAnomalyLogThrottle,
} from "./inventory/shipment-commit-reconciler";
import {
  probeShipmentCommitSchema,
  shipmentCommitSchemaHealthCheck,
  type ShipmentCommitSchemaStatus,
} from "./inventory/shipment-commit-schema";
import { buildOrdersPaidConsumerRuntimes } from "./consumers/orders-paid.consumers";
import { buildOrderRefundSettlementConsumerRuntimes } from "./consumers/order-refund-settlement.consumers";
import { buildOrdersRefundCompletedConsumerRuntimes } from "./consumers/orders-refund-completed.consumers";
import { buildTrackingBusinessConsumerRuntimes } from "./consumers/tracking-business.consumers";
import { buildUsageRecordedConsumerRuntimes } from "./consumers/usage-recorded.consumers";
import { assertWorkerTenantModeSupported } from "./tenant-mode-guard";
import { startDeliveryRetrySweep } from "./delivery-retry-runtime";
import { startLeadTrackingSweep } from "./lead-tracking-sweep-runtime";
import { startTrackingRetention } from "./tracking-retention-runtime";
import { startHealthServer } from "./health-server";
import { buildLeadTrackingSweep } from "./tracking/lead-tracking-wiring";
import { startOutboxDelivery } from "./outbox-delivery-runtime";
import { startOutboxRelay } from "./outbox-relay-runtime";
import { startShipmentCommitReconciler } from "./shipment-commit-reconciler-runtime";
import { wireSecurityProvisioning } from "./security/wire-security-provisioning";
import { startRuntimeTelemetry } from "./telemetry";

/**
 * Every consumer the worker registers UNCONDITIONALLY, in registration order. Extracted from
 * {@link startWorker} so `worker-topics-provisioned.test.ts` checks exactly the list the worker
 * runs: under `EVENT_TRANSPORT=kafka` a consumer whose topic is not provisioned makes
 * `ConsumerSupervisor.startAll()` throw, and the outbox relay is only started after that call
 * returns, so one unprovisioned topic here stops the whole worker, relay included
 * (`allowAutoTopicCreation: false`, `packages/kafka`). Under `postgres` there are no topics, and
 * this list is instead what the delivery loop is handed — a consumer missing from it receives
 * nothing under either transport.
 */
export function buildAlwaysOnConsumerRuntimes(runtime: RuntimeCore): readonly SupervisedConsumer[] {
  return [
    buildPaymentCapturedRuntime(runtime),

    // C-2 (Task 17b): nothing subscribed to `orders.order.paid` anywhere in this repo, so a paid
    // order posted no ledger entry (Finance's `OrdersPaidConsumer` had zero callers), earned no
    // loyalty points, updated no customer profile, and created no confirmation notification (the
    // delivery half — QueueNotification/SendNotification — is still a separately-tracked gap, since
    // every delivery provider in this codebase remains an in-memory stub).
    //
    // WHICH orders actually reach these four, stated plainly because the obvious reading is wrong:
    // ONLY orders that reach `paid`/`payment_received` via the LEGACY `PlaceOrder` + admin-mark-paid
    // path, because `orders.order.paid` is raised solely by `markPaid`/`completePayment`
    // (`services/orders/src/domain/order.ts`). Orders created by the checkout flow
    // (`CreateOrderFromCheckout` → `Order.createFromCheckout`) sit at status `created` and never
    // transition further under any code path that exists today, so NONE of these four fire for the
    // checkout flow. That is an OPEN C-2 sub-gap awaiting a product decision on how payment capture
    // integrates with checkout completion — not something to close by fabricating a payment
    // reference, which would push wrong-but-plausible entries into Finance's ledger. The current
    // behavior is regression-pinned by
    // `apps/admin/src/http/cart-checkout-pricing-security.e2e.test.ts`; full reasoning in
    // `api.ts`'s `assertProductionIntegrationPortsConfigured` doc comment.
    //
    // Registered UNCONDITIONALLY, unlike the two gated blocks below: those depend on external
    // infrastructure (Ory, a seeded tracking registry) that is genuinely absent in some environments,
    // whereas these four need only Kafka + Prisma — always present wherever the worker runs at all.
    // Same reasoning as `buildPaymentCapturedRuntime` above, the closest sibling, which is also
    // ungated; a flag here would be a speculative switch whose "off" position is a silently broken
    // paid-order flow.
    ...buildOrdersPaidConsumerRuntimes(runtime, runtime.metrics),

    // WP-11 (F-11): `PaymentsCapturedConsumer`/`RefundsIssuedConsumer` (`services/finance`) had zero
    // callers — every captured payment posted no fee entry and every issued refund posted no contra
    // entry, silently. Registered unconditionally, same reasoning as `buildOrdersPaidConsumerRuntimes`
    // just above: needs only Kafka + Prisma, always present wherever the worker runs at all.
    ...buildFinanceSettlementConsumerRuntimes(runtime, runtime.metrics),

    // Record completed refunds atomically with the consumer inbox.
    ...buildOrdersRefundCompletedConsumerRuntimes(runtime, runtime.metrics),

    // Close the refund staff asked for once its money is known, and put unshipped units back on sale.
    ...buildOrderRefundSettlementConsumerRuntimes(runtime, runtime.metrics),

    // G-79 (usage metering, link 2): `platform.usage.recorded` had a producer path (`CreateProduct`) and a
    // writer (`RecordUsage`) with nothing between them, so `GET /usage-counters` could never return a
    // number. Registered unconditionally, same reasoning as the blocks above: needs only Kafka + Prisma.
    ...buildUsageRecordedConsumerRuntimes(runtime, runtime.metrics),

    // T14.5 (dunning): opens a durable Notification row (never a provider call — see that file's doc
    // comment) on entered_grace/recovered_from_grace/dunning_exhausted. Registered unconditionally,
    // same reasoning as the two blocks above: needs only Kafka + Prisma, always present. Whether the
    // resulting notification is ever actually DELIVERED is gated at boot by `api.ts`'s
    // `assertProductionDunningNotificationsConfigured`, not by anything here.
    ...buildDunningNotificationsConsumerRuntimes(runtime, runtime.metrics),
  ];
}

/**
 * The consumers, as the broker-less transport needs them. Refuses — naming the consumer — if any
 * registered consumer cannot be delivered to directly: silently leaving one out would be a consumer
 * that is registered, reported, and never receives an event.
 */
export function asDirectConsumers(
  consumers: readonly SupervisedConsumer[],
): readonly DirectConsumer[] {
  return consumers.map((consumer) => {
    const candidate = consumer as Partial<DirectConsumer>;
    if (typeof candidate.deliver !== "function" || typeof candidate.deadLetter !== "function") {
      throw new Error(
        `EVENT_TRANSPORT=postgres: consumer "${consumer.consumerGroup}" on "${consumer.topic}" has no ` +
          "broker-less delivery (deliver/deadLetter) and would never receive an event.",
      );
    }
    return candidate as DirectConsumer;
  });
}

/**
 * The activation evidence of the rollout runbook (step 9): one log line naming EVERY registered consumer by
 * `consumerGroup` and `topic`. `ConsumerSupervisor.register()` is silent and only the Kafka `startAll()` logs a group, so
 * under `EVENT_TRANSPORT=postgres` nothing else would say which consumers a healthy worker actually serves.
 * `delivery` says where the list goes: `direct` (handed to the broker-less delivery loop), `kafka` (started by the
 * supervisor), or `withheld` (postgres, schema not ready: registered but nothing is delivered to them).
 */
function logRegisteredConsumers(
  runtime: RuntimeCore,
  transport: RuntimeConfig["EVENT_TRANSPORT"],
  consumers: readonly { readonly consumerGroup: string; readonly topic: string }[],
  delivery: "direct" | "kafka" | "withheld",
): void {
  runtime.logger.info("worker.consumers_registered", {
    transport,
    delivery,
    count: consumers.length,
    consumers: consumers.map(({ consumerGroup, topic }) => ({ consumerGroup, topic })),
  });
}

export interface StartWorkerOptions {
  /**
   * Answers "is the shipment-commit schema (migration `20261213000000_inventory_order_shipment`) in place?". Defaults
   * to the real catalog probe. Tests inject one: their `core.prisma` points at nothing.
   */
  readonly schemaProbe?: (core: RuntimeCore) => Promise<ShipmentCommitSchemaStatus>;
}

/** The probe never rejects by contract; an injected one that does is treated exactly like a failed probe. */
async function resolveShipmentCommitSchema(
  runtime: RuntimeCore,
  probe: (core: RuntimeCore) => Promise<ShipmentCommitSchemaStatus>,
): Promise<ShipmentCommitSchemaStatus> {
  try {
    return await probe(runtime);
  } catch (error) {
    return {
      ready: false,
      missing: [],
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Worker entrypoint (Sprint 2.9): the Kafka consumer fleet under the `ConsumerSupervisor`
 * (health = readiness; lag via admin), starting with the platform's first real cross-context
 * flow — `payments.payment_intent.captured` → `MarkOrderPaid` over the PRODUCTION Prisma slice
 * (tx-scoped outbox, Postgres inbox idempotency, retry topics, DLQ topic + row).
 *
 * The Temporal worker joins this process when its activities become composable — blocked
 * honestly on: a price-quote use case (read side, G-8), the ADR-0013 reservation-commit
 * implementation, and payments carrying the checkout-session ref for the signal bridge
 * (ADR-0012 follow-up, G-40). Registering a worker whose activities cannot exist would be a
 * fake adapter, which this codebase does not do.
 *
 * `EVENT_TRANSPORT=postgres` runs the SAME registered consumers with no broker: none of them is
 * started against Kafka, and `startOutboxDelivery` hands them outbox rows directly instead. The
 * supervisor is still built and returned (it is the list of what is registered), but under that
 * transport its `status()` reports every consumer as not running — they have no Kafka consumer to
 * run — and its health check is not registered; the delivery loop's is.
 *
 * Wave 3b-1b-1: a catalog-only schema probe runs first and gates the two inventory shipment-commit
 * consumers and — under postgres — the whole delivery loop (see the comment at the probe).
 */
export async function startWorker(
  config: RuntimeConfig,
  core?: RuntimeCore,
  options: StartWorkerOptions = {},
): Promise<ConsumerSupervisor> {
  // T10.4 / G-64: the consumers route by the envelope's tenant, so multi mode is possible here. The
  // guard still refuses for anything genuinely bound to one tenant (see tenant-mode-guard.ts).
  // Refuse BEFORE building anything.
  assertWorkerTenantModeSupported(config.TENANT_MODE, config);
  const runtime = core ?? buildRuntimeCore(config);
  // H-03: see api.ts — same activation, this process's role suffix.
  const telemetry = startRuntimeTelemetry(config, "worker");

  // Wave 3b-1b-1 (S2): is the database ready for the shipment-commit consumers? Decided BEFORE anything is registered
  // or delivered, because under EVENT_TRANSPORT=postgres a delivery loop that runs without these consumers would mark
  // `fulfillment.order.shipment_dispatched.v1` / `orders.order.cancelled.v1` rows delivered or unrouted, and the stock
  // effect would be lost for good. Not ready (or cannot tell): the process stays alive and reports unhealthy
  // (`/readyz` 503); under postgres NO delivery loop starts, under Kafka the two new groups are not started. There is
  // no automatic re-probe: migration applied, then a verified worker restart.
  const schema = await resolveShipmentCommitSchema(
    runtime,
    options.schemaProbe ?? probeShipmentCommitSchema,
  );
  if (!schema.ready) {
    runtime.logger.error("inventory.shipment_commit.schema_missing", {
      missing: schema.missing,
      ...(schema.error === undefined ? {} : { error: schema.error }),
    });
    runtime.health.register(shipmentCommitSchemaHealthCheck(schema));
  }

  const supervisor = new ConsumerSupervisor(runtime.kafka, runtime.logger);
  const registered: SupervisedConsumer[] = [];
  const register = (consumerRuntime: SupervisedConsumer): void => {
    supervisor.register(consumerRuntime);
    registered.push(consumerRuntime);
  };
  for (const consumerRuntime of buildAlwaysOnConsumerRuntimes(runtime)) {
    register(consumerRuntime);
  }

  // C-07: the consumer of `tracking.event.captured.v1`. Until this line the collector published to
  // that topic and nothing subscribed — every beacon was accepted, written to Kafka and aged out
  // unprocessed. Config-gated (`TRACKING_INGEST_ENABLED`, default on since P2-D2: an unconnected store has an
  // empty registry, which is valid); `buildTrackingIngestRuntime` returns null when it is off.
  const trackingIngest = buildTrackingIngestRuntime(runtime);
  if (trackingIngest !== null) register(trackingIngest);

  // Tracking P2-D3/D6: the order events that become server Purchase / Delivered / Cancelled tracking events
  // (`tracking.event.captured.v1` through the outbox, so they run through the ingest consumer above). Same gate as
  // the ingest consumer: an empty list when `TRACKING_INGEST_ENABLED` is off.
  for (const consumerRuntime of buildTrackingBusinessConsumerRuntimes(runtime, runtime.metrics)) {
    register(consumerRuntime);
  }

  // H-04: bootstrapSecurity + the three principal-provisioning consumers (security-provisioning.
  // consumers.ts) had zero callers — the Security principal/role store was never populated from
  // Identity events. Config-gated (`SECURITY_PRINCIPAL_PROVISIONING`, default off); returns null when
  // it is off, same convention as buildTrackingIngestRuntime above.
  const securityProvisioning = await wireSecurityProvisioning(runtime, runtime.metrics);
  if (securityProvisioning !== null) {
    for (const consumerRuntime of securityProvisioning.runtimes) register(consumerRuntime);
  }

  // Wave 3b-1b-1: reserved stock becomes shipped stock on dispatch, and a cancelled order settles its stock. Only with
  // the schema in place — otherwise neither group exists in this process (see the probe above).
  if (schema.ready) {
    for (const consumerRuntime of buildInventoryShipmentCommitConsumerRuntimes(
      runtime,
      runtime.metrics,
    )) {
      register(consumerRuntime);
    }
  }

  // Work that must be stopped, and AWAITED, before the delivery loop is: it may still be inside an attempt's
  // transaction, and `stopDelivery` is what lets the process disconnect from the database. Populated only behind the
  // schema gate (the shipment-commit reconciler's single-flight stop is registered here, below).
  const stopBeforeDelivery: (() => Promise<void>)[] = [];

  let stopDelivery: () => Promise<void>;
  if (config.EVENT_TRANSPORT === "postgres" && !schema.ready) {
    // No delivery loop at all: nothing may be marked delivered, unrouted or dead-lettered while the consumers that
    // would handle these rows are absent. The rows stay pending until a restart finds the migration applied.
    runtime.logger.error("inventory.shipment_commit.delivery_withheld", {
      reason: "schema probe not ready",
    });
    logRegisteredConsumers(runtime, config.EVENT_TRANSPORT, registered, "withheld");
    stopDelivery = () => Promise.resolve();
  } else if (config.EVENT_TRANSPORT === "postgres") {
    // No broker: nothing is started against Kafka and no producer is connected. Checked BEFORE the
    // loop starts, so a consumer that cannot be delivered to fails the boot, not the first event.
    const direct = asDirectConsumers(registered);
    // Activation evidence: the list logged is the very list handed to delivery below, nothing derived from it.
    logRegisteredConsumers(runtime, config.EVENT_TRANSPORT, direct, "direct");
    const delivery = startOutboxDelivery(runtime, direct);
    runtime.health.register(delivery.healthCheck());
    // `stop()` DRAINS: it resolves after the pass in flight settled (bounded, logged if exceeded), so the shutdown below
    // never closes the database under a handler's transaction.
    stopDelivery = () => delivery.stop();
  } else {
    runtime.health.register(supervisor.healthCheck());

    logRegisteredConsumers(runtime, config.EVENT_TRANSPORT, registered, "kafka");
    await supervisor.startAll();

    // C-8: the publishing half of the outbox pattern. Without this the rows every repository writes
    // inside its aggregate transaction are never delivered to anyone.
    const outboxProducer = new KafkaMessageProducer(runtime.kafka);
    await outboxProducer.connect();
    const outboxRelay = startOutboxRelay(runtime, outboxProducer);
    stopDelivery = async () => {
      outboxRelay?.stop();
      await outboxProducer.disconnect();
    };
  }

  // Tracking P1-D2: the durable per-destination retry. Deliveries parked by the ingest consumer are retried
  // here inside the vendor's window. Independent of the transport (it reads the database, not the broker),
  // so it starts under both; `null` when tracking ingest is off, since nothing is parked then.
  const retrySweep = buildDeliveryRetrySweep(runtime);
  const retryHandle = retrySweep === null ? null : startDeliveryRetrySweep(runtime, retrySweep);

  // Tracking P1-D10: the privacy retention (anonymous profiles after 400 days, IP/UA in event records after 90,
  // attribution snapshots). Database-only like the retry sweep, so it starts under both transports. It is NOT
  // gated by `TRACKING_INGEST_ENABLED` (review A3): data written while ingest was on keeps ageing out after
  // an operator turns capture off. It builds no registry watcher and no consumer.
  const retentionHandle = startTrackingRetention(runtime, buildTrackingRetention(runtime));

  // Tracking P2-D9: the lead sweeper. A lead whose server event could not be handed over at submit time stays `pending`;
  // this re-sends those older than two minutes (and marks the ones older than seven days failed). Database-only like
  // the sweeps above, so it starts under both transports; `null` when tracking ingest is off (no lead is emitted then).
  const leadSweep = buildLeadTrackingSweep(runtime);
  const leadSweepHandle = leadSweep === null ? null : startLeadTrackingSweep(runtime, leadSweep);

  // Wave 3b-1b-1: the reconciler of dispatched fulfilments whose stock was never settled (a lost or discarded dispatch
  // event). Database-only, so it starts under both transports — but ONLY behind the schema gate: it reads and writes the
  // very columns/index the probe vouched for. Ticks once now and every SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS; its stop is
  // AWAITED before the delivery loop stops (it may be inside an attempt's transaction).
  if (schema.ready) {
    // The reconciler's own coordinator instance (the consumers keep theirs, unthrottled) warns about a repeating anomaly
    // once an hour per (tenant, fulfilment, reason); the report counters are unaffected.
    const anomalyLog = createAnomalyLogThrottle(runtime.logger, () =>
      runtime.clock.now().getTime(),
    );
    const reconcilerHandle = startShipmentCommitReconciler(
      runtime,
      buildShipmentCommitReconciler(runtime, {
        cleanup: buildOrderStockCleanup(runtime, anomalyLog.logger),
        anomalyLog,
      }),
    );
    stopBeforeDelivery.push(() => reconcilerHandle.stop());
  }

  // F5/F3: the worker serves no business traffic, so it has no Fastify server — but its k8s manifest
  // probes /healthz + /readyz and Prometheus scrapes /metrics on the same port (21-deployment-worker
  // .yaml). Without this surface the pod never becomes ready and liveness eventually kills it, and the
  // `messaging_messages_*_total` series (emitted in THIS process) would be unscrapeable.
  const health = startHealthServer(runtime.health, config.PORT, runtime.metrics);

  logger.info("worker started", {
    consumers: supervisor.status().length,
    env: config.APP_ENV,
    transport: config.EVENT_TRANSPORT,
  });

  const shutdown = async (): Promise<void> => {
    logger.info("worker shutting down");
    health.close();
    retryHandle?.stop();
    retentionHandle.stop();
    leadSweepHandle?.stop();
    for (const stop of stopBeforeDelivery) await stop();
    await stopDelivery();
    await supervisor.stopAll();
    await runtime.redis.disconnect();
    await runtime.prisma.$disconnect();
    await telemetry.shutdown();
  };
  process.once("SIGINT", () => void shutdown());
  process.once("SIGTERM", () => void shutdown());
  return supervisor;
}

if (process.argv[1]?.endsWith("worker.ts") || process.argv[1]?.endsWith("worker.js")) {
  startWorker(loadRuntimeConfig()).catch((error: unknown) => {
    logger.error("worker failed to start", { error: String(error) });
    process.exitCode = 1;
  });
}
