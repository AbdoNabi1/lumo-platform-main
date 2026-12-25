import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { OrderDetailDto } from "@/lib/api/orders";
import { en } from "@/messages/en";
import { OrderCancellationCard } from "./order-cancellation-card";

const k = en.orderCancel;
const show = (over: Partial<OrderDetailDto> = {}, mayRefund = true) => {
  const order = {
    id: "order-1",
    status: "cancelled",
    currency: "EGP",
    refundable: false,
    cancellation: {
      reason: "inventory",
      note: "broken",
      staffName: "Ahmed",
      notifyCustomer: true,
      at: "2026-12-01T10:00:00.000Z",
    },
    ...over,
  } as OrderDetailDto;
  render(
    <OrderCancellationCard
      order={order}
      t={en}
      locale="en"
      timeZone="Africa/Cairo"
      mayRefund={mayRefund}
    />,
  );
  return screen.queryByRole("region", { name: k.cardTitle });
};
const owed = { canRefund: true, refundableBalanceMinor: 2500 };

describe("OrderCancellationCard", () => {
  it("who cancelled it, when and why", () => {
    const card = show();
    expect(card).toHaveTextContent("Ahmed cancelled this order on December 1, 2026.");
    expect(card).toHaveTextContent(k.reasons.inventory);
    expect(card).toHaveTextContent("broken");
    expect(card).not.toHaveTextContent("EGP");
  });

  it("nobody to name, no note, and a reason this build does not know", () => {
    const base = { note: null, staffName: null, notifyCustomer: true };
    const card = show({
      cancellation: { ...base, reason: "newer", at: "2026-12-01T10:00:00.000Z" },
    });
    expect(card).toHaveTextContent("Cancelled on December 1, 2026.");
    expect(card).toHaveTextContent(k.reasons.other);
    expect(card).not.toHaveTextContent("null");
  });

  it("money that still has to go back, also when the order was cancelled another way", () => {
    expect(show(owed)?.textContent?.replace(/\u00a0/g, " ")).toContain("EGP 25.00");
  });
  it("points at Refund only for someone who has that button", () => {
    expect(show(owed)).toHaveTextContent(k.owedHint);
  });
  it("a viewer is told what is owed, not to press what is not there", () => {
    const card = show(owed, false);
    expect(card).toHaveTextContent("25.00");
    expect(card).not.toHaveTextContent(k.owedHint);
  });
  it("cancelled another way: the card is there for the money only", () => {
    const { cancellation: _none, ...rest } = { cancellation: undefined, ...owed };
    expect(show({ ...rest, cancellation: undefined } as never)).toHaveTextContent("25.00");
  });
  it("a refund that is not confirmed has its own card: nothing is said to be owed", () => {
    const unconfirmedRefund = { refundId: "r" } as never;
    expect(show({ ...owed, unconfirmedRefund })).not.toHaveTextContent("25.00");
  });
  it.each([
    ["not cancelled", { status: "paid", ...owed }],
    ["cancelled another way, nothing owed", {}],
  ])("%s: no card", (_what, over) => {
    expect(show({ cancellation: undefined, ...over } as never)).toBeNull();
  });

  describe("the customer paid after the order was cancelled (wave 3b-3b)", () => {
    const history = [
      { type: "cancelled", occurredAt: "2026-12-01T10:00:00.000Z" },
      { type: "payment_received", occurredAt: "2026-12-03T10:00:00.000Z" },
      { type: "cancelled", occurredAt: "2026-12-03T10:00:00.001Z" },
    ];
    const LATE = "The customer paid on December 3, 2026, after this order was cancelled.";

    it("says so, with what is owed", () => {
      const card = show({ ...owed, history });
      expect(card).toHaveTextContent(LATE);
      expect(card).toHaveTextContent("25.00");
      expect(card).toHaveTextContent(k.owedHint);
    });
    it("still says so once the money went back, also when nobody is known to have cancelled it", () => {
      const card = show({ cancellation: undefined, history } as never);
      expect(card).toHaveTextContent(LATE);
      expect(card).not.toHaveTextContent("25.00");
    });
    it("an order closed since still owes the money", () => {
      const card = show({ status: "closed", cancellation: undefined, ...owed, history } as never);
      expect(card).toHaveTextContent("25.00");
    });
    it("is not said of an order that was paid first", () => {
      const paidFirst = [history[1], history[0]] as never;
      expect(show({ ...owed, history: paidFirst })).not.toHaveTextContent(/after this order/);
    });
  });
});
