import { OrderRefundSettlement, prismaOrderRefundRestock } from "@platform/admin";
import { PrismaUnitOfWork, setTenantScope, type TransactionClient } from "@platform/db";
import { requireEnvelopeTenant, type IntegrationEvent } from "@platform/domain-events";
import { wireReleaseOrderUnits, wireRestockReturnedItems } from "@platform/inventory";
import {
  KafkaMessageProducer,
  type MessagingMetrics,
  type SupervisedConsumer,
} from "@platform/kafka";
import type { EventHandler } from "@platform/messaging";
import { PrismaOrderRefundRequestRepository, type RefundCompletedPayload } from "@platform/orders";
import type { Logger } from "@platform/utils";
import type { RuntimeCore } from "../composition";
import { buildProcessedConsumer } from "../security/consumer-runtime";
import {
  buildOrderStockStores,
  CONSUMER_TRANSACTION_OPTIONS,
} from "./inventory-shipment-commit.consumers";

/** Inbox/consumer groups. Apart from `orders.refund-completed`: a stock problem must never hold back the money record. */
export const ORDER_REFUND_PAID_GROUP = "orders.refund-request-paid";
export const ORDER_REFUND_UNPAID_GROUP = "orders.refund-request-unpaid";

const EVENT_OF = {
  done: "payments.refund.completed",
  void: "payments.refund.failed",
} as const;

/**
 * Wave 3b-2b: closes the refund staff asked for on the refund page once Payments knows whether it was paid. The
 * event is written with the money row, so this finishes a refund whose route died, was answered "unconfirmed" and
 * settled later, or failed to free the stock. A refund made elsewhere has no request and is acknowledged.
 */
export class OrderRefundSettlementHandler implements EventHandler<
  RefundCompletedPayload,
  TransactionClient
> {
  readonly eventType: string;
  readonly eventVersion = 1;
  constructor(
    private readonly to: keyof typeof EVENT_OF,
    private readonly deps: {
      readonly settlement: Pick<OrderRefundSettlement, "settle">;
      readonly logger: Logger;
    },
  ) {
    this.eventType = EVENT_OF[to];
  }

  handle(): Promise<void> {
    return Promise.reject(new Error("OrderRefundSettlementHandler requires the atomic path"));
  }

  async handleAtomic(
    event: IntegrationEvent<RefundCompletedPayload>,
    tx: TransactionClient,
  ): Promise<void> {
    const tenantId = requireEnvelopeTenant(event, "OrderRefundSettlementHandler");
    const { orderRef, refundKey } = event.payload;
    // An older refund without a key cannot belong to a request.
    if (refundKey === undefined) return;
    await setTenantScope(tx, tenantId);
    const outcome = await this.deps.settlement.settle(
      { tenantId, orderId: orderRef, refundKey, to: this.to, at: new Date(event.occurredAt) },
      tx,
    );
    if (!outcome.settled) return;
    this.deps.logger.info("orders.refund_request.settled", {
      messageId: event.messageId,
      tenantId,
      orderId: orderRef,
      state: this.to,
      releasedUnits: outcome.releasedUnits,
      ...(outcome.restockedUnits === undefined ? {} : { restockedUnits: outcome.restockedUnits }),
    });
  }
}

/** Registered unconditionally: the request tables are migrated before this worker is released. */
export function buildOrderRefundSettlementConsumerRuntimes(
  core: RuntimeCore,
  metrics?: MessagingMetrics,
): readonly SupervisedConsumer[] {
  const stores = buildOrderStockStores(core);
  const stock = {
    prisma: core.prisma,
    serializer: core.serializer,
    idGenerator: core.idGenerator,
    clock: core.clock,
  };
  const settlement = new OrderRefundSettlement({
    ...stores,
    requests: new PrismaOrderRefundRequestRepository({ prisma: core.prisma }),
    release: wireReleaseOrderUnits(stock),
    restock: prismaOrderRefundRestock(wireRestockReturnedItems(stock), stores.fulfilments),
  });
  const build = (to: keyof typeof EVENT_OF, group: string): SupervisedConsumer =>
    buildProcessedConsumer<RefundCompletedPayload, TransactionClient>(
      core,
      new OrderRefundSettlementHandler(to, { settlement, logger: core.logger }),
      group,
      new KafkaMessageProducer(core.kafka),
      metrics,
      new PrismaUnitOfWork(core.prisma, CONSUMER_TRANSACTION_OPTIONS),
    );
  return [build("done", ORDER_REFUND_PAID_GROUP), build("void", ORDER_REFUND_UNPAID_GROUP)];
}
