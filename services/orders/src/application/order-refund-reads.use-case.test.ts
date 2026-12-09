import { beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryOrderRefundRepository } from "../infrastructure/in-memory-order-refund-repository";
import { ListOrderRefunds } from "./list-order-refunds.use-case";
import { GetOrderRefundTotals } from "./get-order-refund-totals.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

const orderId = "00000000-0000-4000-8000-000000000001";
const refundId = "00000000-0000-4000-8000-000000000002";
const intentId = "00000000-0000-4000-8000-000000000003";

describe("order refund reads", () => {
  it("returns only tenant-owned records and totals", async () => {
    const refunds = new InMemoryOrderRefundRepository();
    await refunds.insertIfAbsent(
      {
        id: refundId,
        tenantId: "a",
        orderId,
        paymentIntentId: intentId,
        paymentRefundId: refundId,
        source: "returns",
        amountMinor: 2500,
        currency: "USD",
        refundedAt: new Date("2026-01-01"),
      },
      "a",
    );
    const list = new ListOrderRefunds({ refunds });
    const totals = new GetOrderRefundTotals({ refunds });
    const a = await list.execute({ tenantId: "a", orderId });
    const b = await list.execute({ tenantId: "b", orderId });
    const sum = await totals.execute({ tenantId: "a", orderIds: [orderId] });
    expect(a.ok && a.value).toHaveLength(1);
    expect(b).toEqual({ ok: true, value: [] });
    expect(sum.ok && sum.value.get(orderId)).toBe(2500);
  });

  it("propagates repository failures rather than returning empty results", async () => {
    const refunds = new InMemoryOrderRefundRepository();
    vi.spyOn(refunds, "listByOrder").mockRejectedValue(new Error("read failed"));
    vi.spyOn(refunds, "sumCompletedByOrders").mockRejectedValue(new Error("sum failed"));
    await expect(
      new ListOrderRefunds({ refunds }).execute({ tenantId: "a", orderId }),
    ).rejects.toThrow("read failed");
    await expect(
      new GetOrderRefundTotals({ refunds }).execute({ tenantId: "a", orderIds: [orderId] }),
    ).rejects.toThrow("sum failed");
  });
});
