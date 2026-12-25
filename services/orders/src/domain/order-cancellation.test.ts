import { describe, expect, it } from "vitest";
import { id } from "../testing/order-refund-fixture";
import { orderCancellation } from "../testing/order-cancellation-fixture";
import { orderAt } from "../testing/order-at-fixture";
import { assertNewCancellation, CANCEL_NOTE_MAX, CANCEL_REASONS } from "./order-cancellation";
import { canTransition, type OrderEventType } from "./order-event";
import { derivePaymentStatus } from "./order-statuses";

const AT = new Date("2026-12-26T10:00:00.000Z");

const MAY: readonly OrderEventType[] = [
  "placed",
  "created",
  "confirmed",
  "held",
  "awaiting_payment",
  "payment_requested",
  "payment_failed",
  "paid",
  "payment_received",
  "ready_for_fulfillment",
  "fulfillment_requested",
];
const MAY_NOT: readonly OrderEventType[] = [
  "refunded",
  "resumed",
  "fulfilled",
  "partially_fulfilled",
  "delivered",
  "return_requested",
  "returned",
  "refund_requested",
  "cancelled",
  "closed",
];

describe("Order.cancelByStaff", () => {
  it.each(MAY)("cancels an order that is %s, saying where it came from", (status) => {
    const order = orderAt(status);
    order.cancelByStaff(id(1), AT);
    expect(order.status).toBe("cancelled");
    const [event, ...rest] = order.pullDomainEvents();
    expect(rest).toEqual([]);
    expect(event).toMatchObject({ data: { fromStatus: status, toStatus: "cancelled" } });
    expect(order.history.at(-1)).toMatchObject({ type: "cancelled", occurredAt: AT });
  });

  it.each(MAY_NOT)("refuses an order that is %s and leaves it alone", (status) => {
    const order = orderAt(status);
    expect(() => {
      order.cancelByStaff(id(1), AT);
    }).toThrow(`Cannot cancel an order from "${status}"`);
    expect(order.status).toBe(status);
    expect(order.pullDomainEvents()).toEqual([]);
  });

  it("the open transition still refuses a paid order, so an older caller cannot cancel one", () => {
    for (const paid of ["paid", "payment_received"] as const) {
      expect(canTransition(paid, "cancelled")).toBe(false);
    }
  });

  it("a paid order stays paid after it, so its money can still be returned", () => {
    const paid = orderAt("payment_received");
    paid.cancelByStaff(id(1), AT);
    expect(derivePaymentStatus(paid.history)).toBe("paid");
    const unpaid = orderAt("payment_requested");
    unpaid.cancelByStaff(id(1), AT);
    expect(derivePaymentStatus(unpaid.history)).toBe("voided");
  });
});

describe("a new cancellation", () => {
  it.each(CANCEL_REASONS)("takes the reason %s", (reason) => {
    expect(() => {
      assertNewCancellation(orderCancellation({ reason }));
    }).not.toThrow();
  });

  it.each([
    ["order id", { orderId: "nope" }],
    ["attempt id", { attemptId: "nope" }],
    ["reason", { reason: "bored" as never }],
    ["empty note", { note: "" }],
    ["long note", { note: "x".repeat(CANCEL_NOTE_MAX + 1) }],
    ["actor", { actorId: " " }],
  ])("refuses a wrong %s", (_name, over) => {
    expect(() => {
      assertNewCancellation(orderCancellation(over));
    }).toThrow("Invalid order cancellation");
  });
});
