import { PrismaOutboxStore, PrismaUnitOfWork, type TransactionClient } from "@platform/db";
import {
  KafkaMessageProducer,
  type MessagingMetrics,
  type SupervisedConsumer,
} from "@platform/kafka";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import {
  OrderEventTranslator,
  OrdersRefundCompletedConsumer,
  PrismaOrderRefundRepository,
  PrismaOrderRepository,
  RecordOrderRefund,
  type RefundCompletedPayload,
} from "@platform/orders";
import type { RuntimeCore } from "../composition";
import { buildProcessedConsumer } from "../security/consumer-runtime";

export function buildOrdersRefundCompletedConsumerRuntimes(
  core: RuntimeCore,
  metrics?: MessagingMetrics,
): readonly SupervisedConsumer[] {
  const unitOfWork = new PrismaUnitOfWork(core.prisma);
  const orders = new PrismaOrderRepository({
    prisma: core.prisma,
    outbox: new OutboxWriter({
      store: new PrismaOutboxStore(core.prisma),
      translator: new OrderEventTranslator(),
      serializer: core.serializer,
      clock: core.clock,
      producer: "orders",
    }),
    context: rootEventContext(core.idGenerator),
  });
  const recordOrderRefund = new RecordOrderRefund({
    orders,
    refunds: new PrismaOrderRefundRepository({ prisma: core.prisma }),
    unitOfWork,
    idGenerator: core.idGenerator,
  });
  return [
    buildProcessedConsumer<RefundCompletedPayload, TransactionClient>(
      core,
      new OrdersRefundCompletedConsumer({ recordOrderRefund, logger: core.logger }),
      "orders.refund-completed",
      new KafkaMessageProducer(core.kafka),
      metrics,
      unitOfWork,
    ),
  ];
}
