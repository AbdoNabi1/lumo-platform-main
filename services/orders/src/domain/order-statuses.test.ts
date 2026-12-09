import { describe, expect, it } from "vitest";
import type { OrderEventType } from "./order-event";
import {
  derivePaymentStatus,
  isOpenOrder,
  NOT_OPEN_EVENT_TYPES,
  ORDER_ENTRY_EVENT_TYPES,
  PAYMENT_DECIDED_EVENT_TYPES,
  ORDER_PAYMENT_STATUSES,
  refundTotalsOf,
  netSalesMinor,
  refundableBalanceMinor,
  canRefundOrder,
} from "./order-statuses";

function history(...types: OrderEventType[]) {
  return types.map((type) => ({ type }));
}

describe("money helpers", () => {
  it("derives totals, net and safe refundable balance", () => {
    expect.hasAssertions();
    expect(ORDER_PAYMENT_STATUSES).toEqual([
      "pending",
      "paid",
      "partially_refunded",
      "refunded",
      "voided",
    ]);
    expect(refundTotalsOf({ totalAmount: () => ({ amountMinor: 10000 }) }, 2500)).toEqual({
      paidMinor: 10000,
      completedMinor: 2500,
    });
    expect(
      netSalesMinor({ totalMinor: 10000, completedMinor: 2500, hasLegacyRefundEvent: false }),
    ).toBe(7500);
    expect(
      netSalesMinor({ totalMinor: 100, completedMinor: 250, hasLegacyRefundEvent: false }),
    ).toBe(0);
    expect(
      netSalesMinor({ totalMinor: 10000, completedMinor: 2500, hasLegacyRefundEvent: true }),
    ).toBe(0);
    const facts = {
      paymentStatus: "paid" as const,
      hasPaymentRef: true,
      totalMinor: 10000,
      completedMinor: 2500,
      intentRemainingMinor: 6000,
    };
    expect(refundableBalanceMinor(facts)).toBe(6000);
    expect(refundableBalanceMinor({ ...facts, intentRemainingMinor: null })).toBe(0);
    expect(refundableBalanceMinor({ ...facts, hasPaymentRef: false })).toBe(7500);
    expect(refundableBalanceMinor({ ...facts, paymentStatus: "refunded" })).toBe(0);
    expect(canRefundOrder(1, "partially_refunded")).toBe(true);
    expect(canRefundOrder(0, "paid")).toBe(false);
    expect(canRefundOrder(1, "pending")).toBe(false);
  });
});

describe("refund-aware payment status", () => {
  it.each([
    ["partial", ["paid"], 10000, 2500, "partially_refunded"],
    ["full", ["paid"], 10000, 10000, "refunded"],
    ["over", ["paid"], 10000, 12000, "refunded"],
    ["legacy", ["refunded"], 10000, 2500, "refunded"],
    ["cancelled", ["cancelled"], 10000, 3000, "partially_refunded"],
    ["pending", ["created"], 10000, 0, "pending"],
    ["free", ["paid"], 0, 0, "paid"],
    ["before paid event", ["created"], 100, 100, "refunded"],
  ] as const)("%s", (_name, types, paidMinor, completedMinor, expected) => {
    expect.hasAssertions();
    expect(derivePaymentStatus(history(...types), { paidMinor, completedMinor })).toBe(expected);
  });
});

describe("derivePaymentStatus", () => {
  it.each<[string, OrderEventType[]]>([
    ["a new checkout order", ["created"]],
    ["confirmed", ["created", "confirmed"]],
    ["awaiting payment", ["created", "confirmed", "awaiting_payment"]],
    [
      "payment requested (cash on delivery, not yet collected)",
      ["created", "confirmed", "awaiting_payment", "payment_requested"],
    ],
    [
      "a failed payment attempt",
      ["created", "confirmed", "awaiting_payment", "payment_requested", "payment_failed"],
    ],
    ["a held order", ["created", "confirmed", "held"]],
    ["a legacy placed order", ["placed"]],
  ])("is pending for %s", (_name, types) => {
    expect(derivePaymentStatus(history(...types))).toBe("pending");
  });

  it.each<[string, OrderEventType[]]>([
    ["a legacy paid order", ["placed", "paid"]],
    [
      "payment received",
      ["created", "confirmed", "awaiting_payment", "payment_requested", "payment_received"],
    ],
    [
      "ready for fulfillment",
      [
        "created",
        "confirmed",
        "awaiting_payment",
        "payment_requested",
        "payment_received",
        "ready_for_fulfillment",
      ],
    ],
    [
      "fulfilled",
      [
        "created",
        "confirmed",
        "awaiting_payment",
        "payment_requested",
        "payment_received",
        "ready_for_fulfillment",
        "fulfillment_requested",
        "fulfilled",
      ],
    ],
    [
      "delivered and closed",
      [
        "created",
        "confirmed",
        "awaiting_payment",
        "payment_requested",
        "payment_received",
        "ready_for_fulfillment",
        "fulfillment_requested",
        "fulfilled",
        "delivered",
        "closed",
      ],
    ],
  ])("is paid for %s", (_name, types) => {
    expect(derivePaymentStatus(history(...types))).toBe("paid");
  });

  it.each<[string, OrderEventType[]]>([
    ["a legacy refunded order", ["placed", "paid", "refunded"]],
    [
      "a refund requested after a return",
      [
        "created",
        "confirmed",
        "awaiting_payment",
        "payment_requested",
        "payment_received",
        "ready_for_fulfillment",
        "fulfillment_requested",
        "fulfilled",
        "delivered",
        "return_requested",
        "returned",
        "refund_requested",
      ],
    ],
    [
      "a refunded order that was then closed",
      [
        "created",
        "confirmed",
        "awaiting_payment",
        "payment_requested",
        "payment_received",
        "ready_for_fulfillment",
        "fulfillment_requested",
        "fulfilled",
        "delivered",
        "return_requested",
        "returned",
        "refund_requested",
        "closed",
      ],
    ],
  ])("is refunded for %s", (_name, types) => {
    expect(derivePaymentStatus(history(...types))).toBe("refunded");
  });

  it.each<[string, OrderEventType[]]>([
    ["an order cancelled before any payment", ["created", "cancelled"]],
    [
      "a cancelled order that was awaiting payment",
      ["created", "confirmed", "awaiting_payment", "cancelled"],
    ],
    ["a cancelled, closed order", ["created", "cancelled", "closed"]],
    ["a legacy placed order that was cancelled", ["placed", "cancelled"]],
    [
      "a cash-on-delivery order cancelled while its collection was still pending",
      ["created", "confirmed", "awaiting_payment", "payment_requested", "cancelled"],
    ],
  ])("is voided for %s", (_name, types) => {
    expect(derivePaymentStatus(history(...types))).toBe("voided");
  });

  it("a payment that failed and was retried is still pending until it is received", () => {
    expect(
      derivePaymentStatus(
        history(
          "created",
          "confirmed",
          "awaiting_payment",
          "payment_requested",
          "payment_failed",
          "payment_requested",
        ),
      ),
    ).toBe("pending");
  });

  it("is pending for an empty history (nothing has happened yet)", () => {
    expect(derivePaymentStatus([])).toBe("pending");
  });
});

describe("isOpenOrder (Plan 3D: an order that can still need fulfilling)", () => {
  it("is open while nothing has cancelled or closed it", () => {
    expect(isOpenOrder(history("created"))).toBe(true);
    expect(isOpenOrder(history("placed", "paid"))).toBe(true);
    expect(isOpenOrder(history("created", "confirmed", "payment_received", "delivered"))).toBe(
      true,
    );
  });

  it("is not open once it was cancelled, even if it was closed afterwards or never closed", () => {
    expect(isOpenOrder(history("created", "cancelled"))).toBe(false);
    expect(isOpenOrder(history("created", "cancelled", "closed"))).toBe(false);
  });

  it("is not open once it is closed", () => {
    expect(isOpenOrder(history("created", "delivered", "closed"))).toBe(false);
  });
});

const EVERY_EVENT_TYPE: readonly OrderEventType[] = [
  "placed",
  "paid",
  "refunded",
  "created",
  "confirmed",
  "cancelled",
  "held",
  "resumed",
  "awaiting_payment",
  "payment_requested",
  "payment_received",
  "payment_failed",
  "ready_for_fulfillment",
  "fulfillment_requested",
  "fulfilled",
  "partially_fulfilled",
  "delivered",
  "return_requested",
  "returned",
  "refund_requested",
  "closed",
];

describe("the event-type sets behind the list's SQL predicates (order operations Part 1)", () => {
  it("payment is pending exactly when the history holds none of PAYMENT_DECIDED_EVENT_TYPES", () => {
    for (const type of EVERY_EVENT_TYPE) {
      const history: { type: OrderEventType }[] = [{ type: "created" }, { type }];
      expect(derivePaymentStatus(history) === "pending", type).toBe(
        !PAYMENT_DECIDED_EVENT_TYPES.includes(type),
      );
    }
  });

  it("an order is open exactly when the history holds none of NOT_OPEN_EVENT_TYPES", () => {
    for (const type of EVERY_EVENT_TYPE) {
      const history: { type: OrderEventType }[] = [{ type: "created" }, { type }];
      expect(isOpenOrder(history), type).toBe(!NOT_OPEN_EVENT_TYPES.includes(type));
    }
  });

  it("every order starts with placed (legacy) or created (checkout)", () => {
    expect([...ORDER_ENTRY_EVENT_TYPES].sort()).toEqual(["created", "placed"]);
  });
});
