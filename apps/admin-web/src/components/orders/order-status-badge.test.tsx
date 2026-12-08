import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { OrderPaymentStatusBadge } from "./order-status-badge";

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
