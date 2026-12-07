import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TransactionClient } from "@platform/db";
import type { IntegrationEvent } from "@platform/domain-events";
import type { Logger } from "@platform/utils";
import type { RecordOrderRefund } from "../application/record-order-refund.use-case";
import {
  OrdersRefundCompletedConsumer,
  type RefundCompletedPayload,
} from "./refund-completed.consumer";

beforeEach(() => {
  expect.hasAssertions();
});
const orderId = "00000000-0000-4000-8000-000000000001";
const tx = {} as TransactionClient;
function event(
  payload: Partial<RefundCompletedPayload> = {},
  tenantId: string | undefined = "tenant-a",
): IntegrationEvent<RefundCompletedPayload> {
  return {
    messageId: "message",
    type: "payments.refund.completed",
    eventVersion: 1,
    aggregateId: "intent",
    aggregateType: "refund",
    occurredAt: "2026-01-01T00:00:00.000Z",
    correlationId: "c",
    causationId: "c",
    metadata: {},
    tenantId,
    payload: {
      orderRef: orderId,
      amountMinor: 100,
      currency: "USD",
      refundId: "refund",
      ...payload,
    },
  } as IntegrationEvent<RefundCompletedPayload>;
}
function fixture() {
  const executeIn = vi
    .fn()
    .mockResolvedValue({ ok: true, value: { recorded: true, orderId, recordId: "record" } });
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const consumer = new OrdersRefundCompletedConsumer({
    recordOrderRefund: { executeIn } as unknown as RecordOrderRefund,
    logger: logger as unknown as Logger,
  });
  return { executeIn, logger, consumer };
}
describe("refund completed consumer", () => {
  it("refuses non-atomic handling", async () => {
    await expect(fixture().consumer.handle()).rejects.toThrow(/atomic/);
  });
  it.each(["", undefined])("requires envelope tenant %s", async (tenant) => {
    const { consumer, executeIn } = fixture();
    const e = event();
    await expect(consumer.handleAtomic({ ...e, tenantId: tenant } as typeof e, tx)).rejects.toThrow(
      /tenant/i,
    );
    expect(executeIn).not.toHaveBeenCalled();
  });
  it("acknowledges legacy payload without an id", async () => {
    const { consumer, executeIn, logger } = fixture();
    await consumer.handleAtomic(event({ refundId: undefined }), tx);
    expect(executeIn).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("skipped_legacy_payload"),
      expect.anything(),
    );
  });
  it("classifies the key and forwards tenant, time and the same transaction", async () => {
    const { consumer, executeIn } = fixture();
    await consumer.handleAtomic(event({ refundKey: `${orderId}:order-refund:2` }), tx);
    expect(executeIn).toHaveBeenCalledWith(
      {
        tenantId: "tenant-a",
        orderId,
        paymentIntentId: "intent",
        paymentRefundId: "refund",
        amountMinor: 100,
        currency: "USD",
        refundedAt: new Date("2026-01-01T00:00:00.000Z"),
        source: "order_route",
      },
      tx,
    );
  });
  it("skips non-completed state", async () => {
    const { consumer, executeIn, logger } = fixture();
    await consumer.handleAtomic(event({ state: "failed" }), tx);
    expect(executeIn).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalled();
  });
  it.each(["order_not_found", "currency_mismatch", "duplicate"])(
    "acknowledges %s",
    async (reason) => {
      const { consumer, executeIn, logger } = fixture();
      executeIn.mockResolvedValue({ ok: true, value: { recorded: false, reason } });
      await consumer.handleAtomic(event(), tx);
      expect(reason === "duplicate" ? logger.info : logger.warn).toHaveBeenCalled();
    },
  );
  it("throws a failed recorder result", async () => {
    const { consumer, executeIn } = fixture();
    const error = new Error("invalid");
    executeIn.mockResolvedValue({ ok: false, error });
    await expect(consumer.handleAtomic(event(), tx)).rejects.toBe(error);
  });
});
