import { beforeEach, describe, expect, it } from "vitest";
import type { Order, OrderRefundRecord } from "@platform/orders";
import { orderRefundFieldsOf } from "./order-refund-dto";

beforeEach(() => {
  expect.hasAssertions();
});

const AT = new Date("2026-07-05T00:00:00.000Z");

function order(overrides: { status?: string; paymentRef?: string; events?: string[] } = {}): Order {
  return {
    id: { toString: () => "o-1" },
    status: overrides.status ?? "payment_received",
    paymentRef: overrides.paymentRef,
    history: (overrides.events ?? ["created", "payment_received"]).map((type) => ({
      type,
      occurredAt: AT,
    })),
    totalAmount: () => ({ amountMinor: 10000 }),
  } as unknown as Order;
}

function record(amountMinor: number, id = "r-1"): OrderRefundRecord {
  return {
    id,
    tenantId: "t-1",
    orderId: "o-1",
    paymentIntentId: "i-1",
    paymentRefundId: `pr-${id}`,
    source: "order_route",
    amountMinor,
    currency: "EGP",
    refundedAt: AT,
    recordedAt: AT,
  };
}

describe("orderRefundFieldsOf (one definition of the order's refund facts)", () => {
  it("intent-backed paid order: balance is the intent's remainder", () => {
    expect(orderRefundFieldsOf(order({ paymentRef: "i-1" }), [], 10000)).toMatchObject({
      paymentStatus: "paid",
      refundedMinor: 0,
      refundableBalanceMinor: 10000,
      canRefund: true,
      refunds: [],
    });
  });

  it("partial records: partially_refunded, still refundable up to the intent remainder", () => {
    const fields = orderRefundFieldsOf(order({ paymentRef: "i-1" }), [record(2500)], 7500);
    expect(fields).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedMinor: 2500,
      refundableBalanceMinor: 7500,
      canRefund: true,
    });
    expect(fields.refunds).toEqual([
      {
        id: "r-1",
        amountMinor: 2500,
        currency: "EGP",
        source: "order_route",
        refundedAt: AT.toISOString(),
      },
    ]);
  });

  it("records covering the total: refunded, nothing refundable even if the intent still reports a remainder", () => {
    expect(
      orderRefundFieldsOf(order({ paymentRef: "i-1" }), [record(4000), record(6000, "r-2")], 10000),
    ).toMatchObject({ paymentStatus: "refunded", refundableBalanceMinor: 0, canRefund: false });
  });

  it("an unreadable intent (null remainder) is balance 0 and canRefund false, never a guess", () => {
    expect(orderRefundFieldsOf(order({ paymentRef: "i-1" }), [record(2500)], null)).toMatchObject({
      paymentStatus: "partially_refunded",
      refundableBalanceMinor: 0,
      canRefund: false,
    });
  });

  it("legacy order with no linked payment: refundable only while status is paid, total minus records", () => {
    expect(
      orderRefundFieldsOf(order({ status: "paid", events: ["placed", "paid"] }), [], null),
    ).toMatchObject({ paymentStatus: "paid", refundableBalanceMinor: 10000, canRefund: true });
    expect(
      orderRefundFieldsOf(
        order({ status: "paid", events: ["placed", "paid"] }),
        [record(2500)],
        null,
      ),
    ).toMatchObject({ paymentStatus: "partially_refunded", refundableBalanceMinor: 7500 });
    expect(
      orderRefundFieldsOf(order({ status: "delivered", events: ["placed", "paid"] }), [], null),
    ).toMatchObject({ refundableBalanceMinor: 0, canRefund: false });
  });

  it("a legacy refunded event wins over the records", () => {
    expect(
      orderRefundFieldsOf(
        order({ paymentRef: "i-1", events: ["placed", "paid", "refunded"] }),
        [record(2500)],
        7500,
      ),
    ).toMatchObject({ paymentStatus: "refunded", canRefund: false });
  });
});
