import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { OrderFulfillmentStatusBadge, OrderPaymentStatusBadge } from "./order-status-badge";

describe("OrderFulfillmentStatusBadge — partially_fulfilled (wave 3b-1b-2)", () => {
  it("reads 'Partially fulfilled' / Arabic, with the remaining count as the card title", () => {
    expect.hasAssertions();
    const view = render(<OrderFulfillmentStatusBadge status="partially_fulfilled" t={en} />);
    expect(screen.getByText("Partially fulfilled")).toBeInTheDocument();
    view.unmount();
    const counted = render(
      <OrderFulfillmentStatusBadge status="partially_fulfilled" count={3} t={en} />,
    );
    expect(screen.getByText("Partially fulfilled (3)")).toBeInTheDocument();
    counted.unmount();
    render(<OrderFulfillmentStatusBadge status="partially_fulfilled" t={ar} />);
    expect(screen.getByText(ar.orderFulfillmentStatus.partially_fulfilled)).toBeInTheDocument();
  });

  it("is a warning (work remains), like Unfulfilled — not the neutral Fulfilled and not an unknown token", () => {
    expect.hasAssertions();
    const view = render(
      <>
        <OrderFulfillmentStatusBadge status="partially_fulfilled" t={en} />
        <OrderFulfillmentStatusBadge status="fulfilled" t={en} />
        <OrderFulfillmentStatusBadge status="some_future_status" t={en} />
      </>,
    );
    const partial = view.getByText("Partially fulfilled").className;
    expect(partial).not.toBe(view.getByText("Fulfilled").className);
    expect(partial).not.toBe(view.getByText("some_future_status").className);
    view.unmount();
    const unfulfilled = render(
      <>
        <OrderFulfillmentStatusBadge status="partially_fulfilled" t={en} />
        <OrderFulfillmentStatusBadge status="unfulfilled" t={en} />
      </>,
    );
    expect(unfulfilled.getByText("Partially fulfilled").className).toBe(
      unfulfilled.getByText("Unfulfilled").className,
    );
  });
});

describe("OrderPaymentStatusBadge (wave 3b-1a)", () => {
  it("renders partially_refunded as 'Partially refunded' in English and 'مسترد جزئياً' in Arabic", () => {
    expect.hasAssertions();
    const view = render(<OrderPaymentStatusBadge status="partially_refunded" t={en} />);
    expect(screen.getByText("Partially refunded")).toBeInTheDocument();
    view.unmount();

    render(<OrderPaymentStatusBadge status="partially_refunded" t={ar} />);
    expect(screen.getByText("مسترد جزئياً")).toBeInTheDocument();
  });

  it("keeps every existing status label", () => {
    expect.hasAssertions();
    for (const [status, label] of [
      ["pending", "Payment pending"],
      ["paid", "Paid"],
      ["refunded", "Refunded"],
      ["voided", "Voided"],
    ] as const) {
      const view = render(<OrderPaymentStatusBadge status={status} t={en} />);
      expect(screen.getByText(label)).toBeInTheDocument();
      view.unmount();
    }
  });

  it("an unknown status falls back to its raw key (an older web against a newer API)", () => {
    expect.hasAssertions();
    render(<OrderPaymentStatusBadge status="some_future_status" t={en} />);

    expect(screen.getByText("some_future_status")).toBeInTheDocument();
  });

  it("partially refunded is styled like refunded (outline), not like pending's warning", () => {
    expect.hasAssertions();
    const view = render(
      <>
        <OrderPaymentStatusBadge status="partially_refunded" t={en} />
        <OrderPaymentStatusBadge status="refunded" t={en} />
        <OrderPaymentStatusBadge status="pending" t={en} />
      </>,
    );
    const partial = view.getByText("Partially refunded").className;
    expect(partial).toBe(view.getByText("Refunded").className);
    expect(partial).not.toBe(view.getByText("Payment pending").className);
  });
});
