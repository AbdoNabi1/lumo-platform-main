import { describe, expect, it } from "vitest";
import { latePaymentOf } from "./late-payment";

const rows = (...types: string[]) =>
  types.map((type, i) => ({ type, occurredAt: new Date(i * 1000).toISOString() }));

describe("latePaymentOf", () => {
  it.each([
    ["never cancelled", ["created", "payment_requested", "payment_received"]],
    ["cancelled, never paid", ["created", "payment_requested", "cancelled"]],
    ["paid first, then cancelled", ["created", "payment_received", "cancelled", "refunded"]],
    ["nothing", []],
  ])("%s: none", (_what, types) => {
    expect(latePaymentOf(rows(...types))).toBeUndefined();
  });

  it("the payment, and the row that only repeats the order's status after it", () => {
    const history = rows("created", "cancelled", "payment_received", "cancelled", "refunded");
    expect(latePaymentOf(history)).toEqual({ at: history[2]?.occurredAt, repeated: history[3] });
  });

  it("a cancelled order that had been closed repeats closed", () => {
    const history = rows("cancelled", "closed", "payment_received", "closed");
    expect(latePaymentOf(history)?.repeated).toBe(history[3]);
  });

  it("a row that says something new is not a repeat", () => {
    expect(latePaymentOf(rows("cancelled", "payment_received", "refunded"))).toEqual({
      at: new Date(1000).toISOString(),
    });
  });
});
