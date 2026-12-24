import { OrderStockCleanup } from "@platform/admin";
import {
  lockOrderForStock,
  PrismaOutboxStore,
  PrismaUnitOfWork,
  type TransactionClient,
} from "@platform/db";
import {
  FulfillmentEventTranslator,
  PrismaFulfillmentOrderRepository,
} from "@platform/fulfillment";
import {
  PrismaInventoryAdjustmentLog,
  wireCommitFulfillmentStock,
  wireReleaseOrderReservations,
} from "@platform/inventory";
import {
  KafkaMessageProducer,
  type MessagingMetrics,
  type SupervisedConsumer,
} from "@platform/kafka";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { OrderEventTranslator, PrismaOrderRepository } from "@platform/orders";
import type { RuntimeCore } from "../composition";
import { buildProcessedConsumer } from "../security/consumer-runtime";
import {
  InventoryCancelCleanupHandler,
  InventoryShipmentCommitHandler,
  type CancelledPayload,
  type DispatchedPayload,
} from "./inventory-shipment-commit.handlers";

/** The inbox/consumer group of the dispatch consumer (`platform.inbox_processed_events.consumer_group`). */
export const INVENTORY_SHIPMENT_COMMIT_GROUP = "inventory.shipment-commit";
/** The cancel-cleanup consumer. A SECOND group on `orders.order.cancelled.v1` (beside the tracking one). */
export const INVENTORY_CANCEL_CLEANUP_GROUP = "inventory.cancel-cleanup";

/**
 * Both consumers hold the order's row lock across several stock commits plus a release (and, for a cancellation,
 * wait on it), which Prisma's 5 s interactive-transaction default cannot cover.
 */
export const CONSUMER_TRANSACTION_OPTIONS = { timeoutMs: 30_000, maxWaitMs: 10_000 } as const;

/** The production Prisma stores a worker-side stock transaction reads and writes (the worker has no `wireAdmin`). */
export function buildOrderStockStores(core: RuntimeCore) {
  const context = rootEventContext(core.idGenerator);
  return {
    fulfilments: new PrismaFulfillmentOrderRepository({
      prisma: core.prisma,
      outbox: new OutboxWriter({
        store: new PrismaOutboxStore(core.prisma),
        translator: new FulfillmentEventTranslator(),
        serializer: core.serializer,
        clock: core.clock,
        producer: "fulfillment",
      }),
      context,
    }),
    orders: new PrismaOrderRepository({
      prisma: core.prisma,
      outbox: new OutboxWriter({
        store: new PrismaOutboxStore(core.prisma),
        translator: new OrderEventTranslator(),
        serializer: core.serializer,
        clock: core.clock,
        producer: "orders",
      }),
      context,
    }),
    ledger: new PrismaInventoryAdjustmentLog({ prisma: core.prisma }),
    lockOrder: (tx: unknown, tenantId: string, orderId: string) =>
      lockOrderForStock(tx as TransactionClient, tenantId, orderId),
  };
}

/**
 * The ONE stock coordinator both handlers share — the same class the synchronous cancellation adapter and the
 * reconciler use, over the production Prisma stores (the worker has no `wireAdmin`).
 */
export function buildOrderStockCleanup(
  core: RuntimeCore,
  /** The coordinator's logger; defaults to the core's. The reconciler's instance gets an anomaly-throttled one. */
  logger: RuntimeCore["logger"] = core.logger,
): OrderStockCleanup {
  const stock = {
    prisma: core.prisma,
    serializer: core.serializer,
    idGenerator: core.idGenerator,
    clock: core.clock,
  };
  return new OrderStockCleanup({
    ...buildOrderStockStores(core),
    commit: wireCommitFulfillmentStock(stock),
    release: wireReleaseOrderReservations(stock),
    logger,
  });
}

/**
 * Wave 3b-1b-1: the dispatch consumer (reserved → shipped stock when a fulfilment is dispatched) and the
 * cancel-cleanup consumer (commit what shipped, release the rest when an order is cancelled). Registered by
 * `startWorker` ONLY when the schema probe says the migration is in place — deliberately not part of
 * `buildAlwaysOnConsumerRuntimes`.
 */
export function buildInventoryShipmentCommitConsumerRuntimes(
  core: RuntimeCore,
  metrics?: MessagingMetrics,
): readonly SupervisedConsumer[] {
  const cleanup = buildOrderStockCleanup(core);
  const unitOfWork = (): PrismaUnitOfWork =>
    new PrismaUnitOfWork(core.prisma, CONSUMER_TRANSACTION_OPTIONS);
  return [
    buildProcessedConsumer<DispatchedPayload, TransactionClient>(
      core,
      new InventoryShipmentCommitHandler({ cleanup, logger: core.logger }),
      INVENTORY_SHIPMENT_COMMIT_GROUP,
      new KafkaMessageProducer(core.kafka),
      metrics,
      unitOfWork(),
    ),
    buildProcessedConsumer<CancelledPayload, TransactionClient>(
      core,
      new InventoryCancelCleanupHandler({ cleanup, logger: core.logger }),
      INVENTORY_CANCEL_CLEANUP_GROUP,
      new KafkaMessageProducer(core.kafka),
      metrics,
      unitOfWork(),
    ),
  ];
}
