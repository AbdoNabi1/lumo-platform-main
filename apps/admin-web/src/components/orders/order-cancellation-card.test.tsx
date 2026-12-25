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
});
