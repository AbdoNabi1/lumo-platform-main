import type { TransactionClient } from "@platform/db";
import { requireEnvelopeTenant, type IntegrationEvent } from "@platform/domain-events";
import type { EventHandler } from "@platform/messaging";
import type { Logger } from "@platform/utils";
import type { RecordOrderRefund } from "../application/record-order-refund.use-case";
import { classifyRefundSource } from "../domain/order-refund-record";

export interface RefundCompletedPayload {
  readonly orderRef: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly state?: "requested" | "completed" | "failed";
  readonly refundId?: string | undefined;
  readonly paymentIntentId?: string;
  readonly refundKey?: string;
}
export interface OrdersRefundCompletedConsumerDeps {
  readonly recordOrderRefund: RecordOrderRefund;
  readonly logger: Logger;
}
export class OrdersRefundCompletedConsumer implements EventHandler<
  RefundCompletedPayload,
  TransactionClient
> {
  readonly eventType = "payments.refund.completed";
  readonly eventVersion = 1;
  constructor(private readonly deps: OrdersRefundCompletedConsumerDeps) {}
  handle(): Promise<void> {
    return Promise.reject(new Error("OrdersRefundCompletedConsumer requires the atomic path"));
  }
  async handleAtomic(
    event: IntegrationEvent<RefundCompletedPayload>,
    tx: TransactionClient,
  ): Promise<void> {
    const tenantId = requireEnvelopeTenant(event, "OrdersRefundCompletedConsumer");
    const { payload } = event;
    if (typeof payload.refundId !== "string" || payload.refundId.trim() === "") {
      this.deps.logger.warn("payments.refund.completed skipped_legacy_payload", {
        messageId: event.messageId,
        orderRef: payload.orderRef,
      });
      return;
    }
    if (payload.state !== undefined && payload.state !== "completed") {
      this.deps.logger.warn("payments.refund.completed unexpected_state", {
        messageId: event.messageId,
        state: payload.state,
      });
      return;
    }
    const result = await this.deps.recordOrderRefund.executeIn(
      {
        tenantId,
        orderId: payload.orderRef,
        paymentIntentId: payload.paymentIntentId ?? event.aggregateId,
        paymentRefundId: payload.refundId,
        amountMinor: payload.amountMinor,
        currency: payload.currency,
        refundedAt: new Date(event.occurredAt),
        source: classifyRefundSource(payload.refundKey, payload.orderRef),
      },
      tx,
    );
    if (!result.ok) throw result.error;
    if (!result.value.recorded) {
      const context = {
        messageId: event.messageId,
        orderRef: payload.orderRef,
        reason: result.value.reason,
      };
      if (result.value.reason === "duplicate")
        this.deps.logger.info("orders.refund_record.duplicate", context);
      else this.deps.logger.warn("orders.refund_record.acknowledged_anomaly", context);
    }
  }
}
