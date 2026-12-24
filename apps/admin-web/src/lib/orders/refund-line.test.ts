import { describe, expect, it } from "vitest";
import type { OrderRefundDto } from "@/lib/api/orders";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { isolateName } from "./order-timeline";
import { refundLines, refundTitle, timelineRefunds } from "./refund-line";

const items = [
  { id: "a", name: "Toy", variantTitle: "Red" },
  { id: "b", name: "Cup", variantTitle: null },
];
const refund = (over: Partial<OrderRefundDto> = {}): OrderRefundDto => ({
  id: "r-1",
  amountMinor: 2500,
  currency: "EGP",
  source: "order_route",
  refundedAt: "2026-12-24T10:00:00.000Z",
  detail: {
    staffName: "Ahmed",
    reason: "torn box",
    shippingMinor: 500,
    notifyCustomer: false,
    lines: [
      { orderItemId: "a", from: "unfulfilled", quantity: 1 },
      { orderItemId: "a", from: "fulfilled", quantity: 2 },
      { orderItemId: "b", from: "fulfilled", quantity: 1 },
    ],
  },
  ...over,
});
const { detail: _detail, ...elsewhere } = refund();

describe("a refund in words", () => {
  it("who refunded how much; without a name, Staff; made elsewhere, only the money", () => {
    const money = "EGP 25.00";
    expect(refundTitle(refund(), money, en)).toBe(`${isolateName("Ahmed")} refunded ${money}`);
    const unnamed = refund({ detail: { ...refund().detail!, staffName: null } });
    expect(refundTitle(unnamed, money, en)).toBe(`${isolateName("Staff")} refunded ${money}`);
    expect(refundTitle(elsewhere, money, en)).toBe(`${money} was refunded`);
    expect(refundTitle(refund(), money, ar)).toBe(`${isolateName("Ahmed")} رجّع ${money}`);
  });

  it("one line per product, whichever group its units were in", () => {
    expect(refundLines(refund(), items)).toEqual(["Toy · Red × 3", "Cup × 1"]);
    expect(refundLines(elsewhere, items)).toEqual([]);
    expect(refundLines(refund(), [])).toEqual([]);
  });

  it("an earlier refund the order's own history already tells is not told twice", () => {
    const all = [refund(), refund({ id: "r-2", source: "backfill" })];
    expect(timelineRefunds(all, [{ type: "paid", occurredAt: "" }])).toHaveLength(2);
    expect(
      timelineRefunds(all, [{ type: "refunded", occurredAt: "" }]).map((one) => one.id),
    ).toEqual(["r-1"]);
  });
});
