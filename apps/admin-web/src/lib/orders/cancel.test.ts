import { describe, expect, it } from "vitest";
import type { OrderDetailDto } from "@/lib/api/orders";
import { cancelMoneyOf, isOrderCancelDto, orderCancelAnswer } from "./cancel";

const money = (over: Partial<OrderDetailDto> = {}, paid = true) =>
  cancelMoneyOf({
    cancel: { allowed: true, paid, shippedUnpaid: false },
    paymentRef: "intent-1",
    refundable: true,
    canRefund: true,
    refundableBalanceMinor: 2500,
    ...over,
  } as OrderDetailDto);

describe("what staff can do with the money", () => {
  it("chooses only when money was received and can go back now", () => {
    expect(money()).toEqual({ kind: "choose", balanceMinor: 2500 });
    expect(money({}, false)).toEqual({ kind: "none" });
    expect(money({ canRefund: false, refundableBalanceMinor: 0 })).toEqual({
      kind: "nothing_left",
    });
    expect(money({ paymentRef: null })).toEqual({ kind: "unlinked" });
  });

  it("a refund nobody confirmed comes before the balance, which says nothing then", () => {
    const unconfirmedRefund = { refundId: "r" } as OrderDetailDto["unconfirmedRefund"] & object;
    expect(money({ unconfirmedRefund, canRefund: false, refundableBalanceMinor: 0 })).toEqual({
      kind: "unconfirmed",
    });
  });
});

describe("what the API sends", () => {
  it("reads what stands in the way, also a reason this build does not know", () => {
    const base = { allowed: false, paid: true, shippedUnpaid: false };
    expect(isOrderCancelDto(base)).toBe(true);
    expect(isOrderCancelDto({ ...base, blockedBy: "later-version" })).toBe(true);
    expect(isOrderCancelDto({ ...base, allowed: "yes" })).toBe(false);
    expect(isOrderCancelDto(null)).toBe(false);
  });

  it("only this order, cancelled, with a known end of the money is an answer", () => {
    const answer = orderCancelAnswer("order-1");
    const good = { orderId: "order-1", status: "cancelled", refund: { state: "none" } };
    expect(answer(good)).toBe(true);
    expect(answer({ ...good, orderId: "order-2" })).toBe(false);
    expect(answer({ ...good, status: "paid" })).toBe(false);
    expect(answer({ ...good, refund: { state: "maybe" } })).toBe(false);
    expect(answer({ ...good, refund: undefined })).toBe(false);
  });
});
