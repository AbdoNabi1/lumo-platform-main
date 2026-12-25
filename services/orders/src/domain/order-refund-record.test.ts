import { describe, expect, it } from "vitest";
import { refundKeyCases, refundKeyOrderId } from "./order-refund-key-fixture";
import {
  assertOrderRefundInsert,
  classifyRefundSource,
  isOrderRefundUuid,
  sumCompletedMinor,
  type OrderRefundInsert,
} from "./order-refund-record";

const orderId = "aaaaaaaa-0000-4000-8000-000000000001";
const otherId = "00000000-0000-4000-8000-000000000002";
const record: OrderRefundInsert = {
  id: otherId,
  tenantId: "tenant-a",
  orderId,
  paymentIntentId: otherId,
  paymentRefundId: otherId,
  source: "returns",
  amountMinor: 100,
  currency: "EGP",
  refundedAt: new Date(0),
};

describe("order refund record", () => {
  it("validates insert invariants", () => {
    expect.hasAssertions();
    expect(() => assertOrderRefundInsert(record, "tenant-a")).not.toThrow();
    for (const invalid of [
      { ...record, tenantId: "other" },
      { ...record, amountMinor: 0 },
      { ...record, amountMinor: -1 },
      { ...record, amountMinor: 1.5 },
      { ...record, currency: "EG" },
      { ...record, paymentIntentId: null },
      { ...record, source: "event" as OrderRefundInsert["source"] },
    ]) {
      expect(() => assertOrderRefundInsert(invalid, "tenant-a")).toThrow();
    }
  });
  it("sums completed refunds", () => {
    expect.hasAssertions();
    expect(sumCompletedMinor([])).toBe(0);
    expect(sumCompletedMinor([{ amountMinor: 100 }, { amountMinor: 250 }])).toBe(350);
  });
  it("classifies every shared migration key family", () => {
    expect.hasAssertions();
    for (const item of refundKeyCases) {
      expect(classifyRefundSource(item.key, refundKeyOrderId)).toBe(item.live);
    }
  });
  it.each([
    [`${otherId}:refund:1`, "returns"],
    [`${otherId.toUpperCase()}:refund:12`, "returns"],
    [`${otherId}:refund:0`, "payments_route"],
    [`${otherId}:refund:01`, "payments_route"],
    [`${otherId}:refund:`, "payments_route"],
    [`${otherId}:refund:x`, "payments_route"],
    [`${otherId}:refund:-1`, "payments_route"],
    [`${otherId}:refund:1:2`, "payments_route"],
    [`${otherId}:refund:1\n`, "payments_route"],
    [`x${otherId}:refund:1`, "payments_route"],
    [`${orderId}:refund:1`, "payments_route"],
    [`${orderId}:order-refund:${otherId}`, "order_route"],
  ])("a later attempt of a return's refund is still the return's: %j is %s", (key, source) => {
    expect.hasAssertions();
    expect(classifyRefundSource(key, orderId)).toBe(source);
  });
  it("classifies keys with SQL-equivalent UUID and case semantics", () => {
    expect.hasAssertions();
    expect(classifyRefundSource(`${orderId}:order-refund`, orderId)).toBe("order_route");
    expect(classifyRefundSource(`${orderId}:order-refund:1`, orderId)).toBe("order_route");
    expect(classifyRefundSource(`${otherId}:refund`, orderId)).toBe("returns");
    expect(classifyRefundSource(`${otherId}:REFUND`, orderId)).toBe("returns");
    expect(classifyRefundSource(`${orderId}:order-refund`, orderId.toUpperCase())).toBe(
      "order_route",
    );
    expect(classifyRefundSource(`${orderId.toUpperCase()}:refund`, orderId)).toBe("payments_route");
    expect(classifyRefundSource(`${orderId.toUpperCase()}:order-refund`, orderId)).toBe(
      "payments_route",
    );
    expect(classifyRefundSource("direct-key", orderId)).toBe("payments_route");
    expect(classifyRefundSource(null, orderId)).toBe("payments_route");
    expect(classifyRefundSource(undefined, orderId)).toBe("payments_route");
    expect(isOrderRefundUuid(otherId)).toBe(true);
    expect(isOrderRefundUuid(orderId.toUpperCase())).toBe(true);
    expect(isOrderRefundUuid("not-a-uuid")).toBe(false);
  });
});
