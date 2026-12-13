import { beforeEach, describe, expect, it } from "vitest";
import { orderAllowsManualShipping } from "./order-shippable";

beforeEach(() => {
  expect.hasAssertions();
});

describe("orderAllowsManualShipping", () => {
  it.each(["placed", "confirmed", "paid", "processing", "fulfilled"])(
    "a live order (%s) with money still held may be handed over",
    (status) => {
      expect(orderAllowsManualShipping({ status, paymentStatus: "paid" })).toBe(true);
      expect(orderAllowsManualShipping({ status, paymentStatus: "pending" })).toBe(true);
      expect(orderAllowsManualShipping({ status, paymentStatus: "partially_refunded" })).toBe(true);
    },
  );

  it.each(["cancelled", "closed", "refunded"])(
    "an order that is %s has nothing left to ship",
    (status) => {
      expect(orderAllowsManualShipping({ status, paymentStatus: "paid" })).toBe(false);
    },
  );

  it("a fully refunded payment closes the gap even while the order status stays live (3b-1a)", () => {
    expect(orderAllowsManualShipping({ status: "paid", paymentStatus: "refunded" })).toBe(false);
  });
});
