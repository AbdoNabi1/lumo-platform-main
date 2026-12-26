import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { OrderDetailDto } from "@/lib/api/orders";
import { formatCurrency } from "@/lib/format";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";
import { OrderHeader } from "./order-header";

vi.mock("@/app/orders/actions", () => ({
  advanceOrderAction: vi.fn(),
  refundOrderAction: vi.fn(),
  archiveOrderAction: vi.fn(),
  unarchiveOrderAction: vi.fn(),
}));

function order(overrides: Partial<OrderDetailDto> = {}): OrderDetailDto {
  return {
    id: "order-1",
    orderNumber: "1001",
    status: "payment_requested",
    createdAt: new Date(2026, 9, 9, 20, 27).toISOString(),
    paymentStatus: "pending",
    fulfillmentStatus: "unfulfilled",
    currency: "EGP",
    totalMinor: 3998,
    paymentProvider: "cod",
    refundable: false,
    ...overrides,
  } as OrderDetailDto;
}

/** Opens the Refund dialog and returns its title and the exact text of its description (in `document.body`). */
async function openRefundDialog(t: Dictionary) {
  fireEvent.click(screen.getByRole("button", { name: t.orderPage.refund }));
  const dialog = await screen.findByRole("dialog", { name: t.orderRefundDialog.title });
  const describedBy = dialog.getAttribute("aria-describedby");
  const description = describedBy === null ? null : document.getElementById(describedBy);
  return { dialog, message: String(description?.textContent) };
}

describe("Refund goes to the refund page (wave 3b-2b)", () => {
  const show = (over: Partial<OrderDetailDto>) =>
    render(
      <OrderHeader
        order={order({ paymentRef: "intent-1", canRefund: true, ...over })}
        t={en}
        locale="en"
      />,
    );
  const link = () => screen.queryByRole("link", { name: en.orderPage.refund });
  const button = () => screen.queryByRole("button", { name: en.orderPage.refund });

  it("an order with a linked payment: a link, and no dialog that refunds everything", () => {
    expect.hasAssertions();
    show({});
    expect(link()).toHaveAttribute("href", "/orders/order-1/refund");
    expect(button()).toBeNull();
  });

  it("nothing to refund: the disabled button with its reason", () => {
    expect.hasAssertions();
    show({ canRefund: false });
    expect(link()).toBeNull();
    expect(button()).toBeDisabled();
    expect(button()).toHaveAttribute("title", en.orderPage.refundUnavailable);
  });

  it("without a linked payment the confirm stays: there is only something to record", () => {
    expect.hasAssertions();
    show({ paymentRef: null });
    expect(link()).toBeNull();
    expect(button()).toBeEnabled();
  });
});

describe("Cancel order in the header (wave 3b-3)", () => {
  const cancel = { allowed: true, paid: true, shippedUnpaid: false };
  const item = () => screen.queryByRole("button", { name: en.orderPage.cancelOrder });
  it("the API decides, not the status: a paid order may be cancelled", () => {
    expect.hasAssertions();
    render(<OrderHeader order={order({ status: "paid", cancel })} t={en} locale="en" />);
    fireEvent.click(item() as HTMLElement);
    expect(screen.getByRole("dialog", { name: en.orderCancel.title })).toBeInTheDocument();
  });
  it("an older API says nothing: the status decides, as before", () => {
    expect.hasAssertions();
    const { rerender } = render(<OrderHeader order={order()} t={en} locale="en" />);
    expect(item()).toBeEnabled();
    rerender(<OrderHeader order={order({ status: "paid" })} t={en} locale="en" />);
    expect(item()).toBeNull();
  });
  it("a viewer is offered neither", () => {
    expect.hasAssertions();
    const { rerender } = render(
      <OrderHeader order={order({ cancel })} t={en} locale="en" mayCancel={false} />,
    );
    expect(item()).toBeNull();
    rerender(<OrderHeader order={order()} t={en} locale="en" mayCancel={false} />);
    expect(item()).toBeNull();
  });
});

describe("OrderHeader (Plan 3B)", () => {
  it("shows the short number and both badges", () => {
    render(<OrderHeader order={order()} t={en} locale="en" />);

    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("#1001");
    expect(screen.getByText("Payment pending")).toBeInTheDocument();
    expect(screen.getByText("Unfulfilled")).toBeInTheDocument();
  });

  it("shows the badges that match the order's two statuses", () => {
    render(
      <OrderHeader
        order={order({ paymentStatus: "paid", fulfillmentStatus: "delivered" })}
        t={en}
        locale="en"
      />,
    );

    expect(screen.getByText("Paid")).toBeInTheDocument();
    expect(screen.getByText("Delivered")).toBeInTheDocument();
  });

  it("says when and where the order was placed", () => {
    render(<OrderHeader order={order()} t={en} locale="en" />);

    expect(screen.getByText("October 9, 2026 at 8:27 pm from Online Store")).toBeInTheDocument();
  });

  it("links back to the orders list", () => {
    render(<OrderHeader order={order()} t={en} locale="en" />);

    expect(screen.getByRole("link", { name: en.orderDetail.back })).toHaveAttribute(
      "href",
      "/orders",
    );
  });

  it("enables Refund exactly when the server says the order is refundable — the page does not guess from the status", () => {
    const { rerender } = render(
      <OrderHeader
        order={order({ status: "payment_received", refundable: true })}
        t={en}
        locale="en"
      />,
    );
    expect(screen.getByRole("button", { name: "Refund" })).toBeEnabled();

    rerender(
      <OrderHeader
        order={order({ status: "payment_received", refundable: false })}
        t={en}
        locale="en"
      />,
    );
    expect(screen.getByRole("button", { name: "Refund" })).toBeDisabled();

    rerender(
      <OrderHeader order={order({ status: "paid", refundable: false })} t={en} locale="en" />,
    );
    expect(screen.getByRole("button", { name: "Refund" })).toBeDisabled();
  });

  describe("the Refund confirmation", () => {
    async function confirmFor(
      overrides: Partial<OrderDetailDto>,
      t: Dictionary = en,
      locale: "en" | "ar" = "en",
    ) {
      render(
        <OrderHeader order={order({ refundable: true, ...overrides })} t={t} locale={locale} />,
      );
      return (await openRefundDialog(t)).message;
    }

    it("names the amount that goes back to the customer", async () => {
      const message = await confirmFor({
        paymentProvider: "stripe",
        totalMinor: 3998,
        currency: "USD",
      });

      expect(message).toBe("Refund $39.98 to the customer?");
    });

    it("for cash on delivery adds that the merchant returns the cash themselves", async () => {
      const message = await confirmFor({
        paymentProvider: "cod",
        totalMinor: 3998,
        currency: "USD",
      });

      expect(message).toBe(
        "Refund $39.98 to the customer?\n\nYou'll return the cash yourself; this records it.",
      );
    });

    it("for a payment marked as paid (manual) says to return the money the way it came (M-3)", async () => {
      const message = await confirmFor({
        paymentProvider: "manual",
        totalMinor: 3998,
        currency: "USD",
      });

      expect(message).toBe(
        "Refund $39.98 to the customer?\n\nReturn the money the way you received it; this records it.",
      );
      expect(message).not.toContain(en.orderPage.confirmRefundCash);
    });

    it("says it in Egyptian Arabic for a manual payment", async () => {
      const message = await confirmFor({ paymentProvider: "manual" }, ar, "ar");

      expect(message).toContain(ar.orderPage.confirmRefundManual);
      expect(ar.orderPage.confirmRefundManual).toBe(
        "رجّع الفلوس للعميل بنفس الطريقة اللي استلمتها بيها؛ ده بيسجّل الاسترداد بس.",
      );
    });

    it("is available in Arabic, with the cash line for cash on delivery", async () => {
      const message = await confirmFor({ paymentProvider: "cod" }, ar, "ar");

      expect(message).toContain(ar.orderPage.confirmRefundCash);
      expect(message).not.toContain("{amount}");
      expect(ar.orderPage.confirmRefund).toContain("{amount}");
    });
  });

  it("offers More actions with Cancel order only where the lifecycle allows it", () => {
    const { rerender } = render(
      <OrderHeader order={order({ status: "created" })} t={en} locale="en" />,
    );
    expect(screen.getByText("More actions")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel order" })).toBeInTheDocument();

    // G-126: an unpaid cash-on-delivery order waits at payment_requested and can be cancelled.
    rerender(<OrderHeader order={order({ status: "payment_requested" })} t={en} locale="en" />);
    expect(screen.getByRole("button", { name: "Cancel order" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Print packing slip" })).toBeInTheDocument();

    // Once the payment is received the order is refunded, never cancelled.
    rerender(<OrderHeader order={order({ status: "payment_received" })} t={en} locale="en" />);
    expect(screen.queryByRole("button", { name: "Cancel order" })).toBeNull();
    expect(screen.getByRole("link", { name: "Print packing slip" })).toBeInTheDocument();
  });

  it("renders in Arabic", () => {
    render(<OrderHeader order={order()} t={ar} locale="ar" />);

    expect(screen.getByText("في انتظار الدفع")).toBeInTheDocument();
    expect(screen.getByText("لم يتم التجهيز")).toBeInTheDocument();
    expect(screen.getByText(/من المتجر الإلكتروني/)).toBeInTheDocument();
  });

  it("shows an Archived badge on an archived order", () => {
    render(
      <OrderHeader order={order({ archivedAt: "2026-10-18T09:00:00.000Z" })} t={en} locale="en" />,
    );
    expect(screen.getByText("Archived")).toBeInTheDocument();
    render(
      <OrderHeader order={order({ id: "order-2", orderNumber: "1002" })} t={en} locale="en" />,
    );
    expect(screen.getAllByText("Archived")).toHaveLength(1);
  });

  it("offers Archive only when the server says this staff member may archive", () => {
    const { rerender } = render(<OrderHeader order={order()} t={en} locale="en" canArchive />);
    expect(screen.getByRole("button", { name: "Archive" })).toBeInTheDocument();
    rerender(<OrderHeader order={order()} t={en} locale="en" canArchive={false} />);
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
    rerender(<OrderHeader order={order()} t={en} locale="en" />);
    expect(screen.queryByRole("button", { name: "Archive" })).toBeNull();
  });
});

describe("OrderHeader — the money record (wave 3b-1a)", () => {
  const refundButton = () => screen.getByRole("button", { name: "Refund" });

  it("canRefund wins over refundable, both ways", () => {
    expect.hasAssertions();
    const { rerender } = render(
      <OrderHeader order={order({ canRefund: false, refundable: true })} t={en} locale="en" />,
    );
    expect(refundButton()).toBeDisabled();

    rerender(
      <OrderHeader order={order({ canRefund: true, refundable: false })} t={en} locale="en" />,
    );
    expect(refundButton()).toBeEnabled();
  });

  it("with canRefund absent (an older API) refundable decides, as before", () => {
    expect.hasAssertions();
    const { rerender } = render(
      <OrderHeader order={order({ refundable: true })} t={en} locale="en" />,
    );
    expect(refundButton()).toBeEnabled();

    rerender(<OrderHeader order={order({ refundable: false })} t={en} locale="en" />);
    expect(refundButton()).toBeDisabled();
  });

  it("a fully refunded order that is still `paid` by lifecycle status is not refundable", () => {
    expect.hasAssertions();
    render(
      <OrderHeader
        order={order({
          status: "paid",
          paymentStatus: "refunded",
          canRefund: false,
          refundable: false,
          refundableBalanceMinor: 0,
        })}
        t={en}
        locale="en"
      />,
    );

    expect(refundButton()).toBeDisabled();
    expect(screen.getByText("Refunded")).toBeInTheDocument();
  });

  it("a delivered, collected cash-on-delivery order with canRefund true is refundable", () => {
    expect.hasAssertions();
    render(
      <OrderHeader
        order={order({
          status: "delivered",
          paymentStatus: "paid",
          fulfillmentStatus: "delivered",
          paymentProvider: "cod",
          canRefund: true,
          refundable: false,
        })}
        t={en}
        locale="en"
      />,
    );

    expect(refundButton()).toBeEnabled();
  });

  it("shows the Partially refunded badge in the header", () => {
    expect.hasAssertions();
    render(
      <OrderHeader order={order({ paymentStatus: "partially_refunded" })} t={en} locale="en" />,
    );

    expect(screen.getByText("Partially refunded")).toBeInTheDocument();
  });

  describe("the confirmation names what is left", () => {
    async function confirmFor(
      overrides: Partial<OrderDetailDto>,
      t: Dictionary = en,
      locale: "en" | "ar" = "en",
    ) {
      render(
        <OrderHeader
          order={order({ canRefund: true, refundable: true, ...overrides })}
          t={t}
          locale={locale}
        />,
      );
      return (await openRefundDialog(t)).message;
    }

    it("'Refund the remaining {amount}' with the API's balance, in the order currency", async () => {
      expect.hasAssertions();
      expect(
        await confirmFor({
          paymentProvider: "stripe",
          totalMinor: 3998,
          currency: "USD",
          refundableBalanceMinor: 2500,
        }),
      ).toBe("Refund the remaining $25.00 to the customer?");
    });

    it("keeps the cash line after the remaining-amount sentence", async () => {
      expect.hasAssertions();
      expect(
        await confirmFor({ paymentProvider: "cod", currency: "USD", refundableBalanceMinor: 1000 }),
      ).toBe(
        "Refund the remaining $10.00 to the customer?\n\nYou'll return the cash yourself; this records it.",
      );
    });

    it("keeps the manual-payment line after the remaining-amount sentence", async () => {
      expect.hasAssertions();
      expect(
        await confirmFor({
          paymentProvider: "manual",
          currency: "USD",
          refundableBalanceMinor: 1000,
        }),
      ).toBe(
        "Refund the remaining $10.00 to the customer?\n\nReturn the money the way you received it; this records it.",
      );
    });

    it("an older API (no balance) keeps today's copy with the whole total", async () => {
      expect.hasAssertions();
      expect(
        await confirmFor({ paymentProvider: "stripe", totalMinor: 3998, currency: "USD" }),
      ).toBe("Refund $39.98 to the customer?");
    });

    it("says it in Arabic with the amount filled in", async () => {
      expect.hasAssertions();
      const message = await confirmFor(
        { paymentProvider: "stripe", currency: "EGP", refundableBalanceMinor: 2500 },
        ar,
        "ar",
      );

      expect(message).not.toContain("{amount}");
      expect(message).toBe(
        ar.orderPage.confirmRefundRemaining.replace("{amount}", formatCurrency("ar", 2500, "EGP")),
      );
      expect(message).toContain("المتبقي");
      expect(ar.orderPage.confirmRefundRemaining).toBe(
        "هل تريد رد المبلغ المتبقي {amount} للعميل؟",
      );
    });
  });
});

describe("Edit in the header (wave 3b-4a)", () => {
  const link = (t: Dictionary = en) => screen.queryByRole("link", { name: t.orderEdit.action });
  const item = (t: Dictionary = en) =>
    screen.queryByRole("button", { name: t.orderEdit.menuAction });
  const show = (over: Partial<OrderDetailDto>, mayEdit = true, t: Dictionary = en) =>
    render(
      <OrderHeader order={order(over)} t={t} locale={t === en ? "en" : "ar"} mayEdit={mayEdit} />,
    );

  it("an editable order: a link to its edit page, and nothing in the menu", () => {
    expect.hasAssertions();
    show({ edit: { allowed: true, orderVersion: 3 } });
    expect(link()).toHaveAttribute("href", "/orders/order-1/edit");
    expect(item()).toBeNull();
  });

  it.each(["payment", "shipped", "label", "records"] as const)(
    "blocked by %s: the menu says why in one line",
    (blockedBy) => {
      expect.hasAssertions();
      show({ edit: { allowed: false, blockedBy } });
      expect(link()).toBeNull();
      expect(item()).toBeDisabled();
      expect(item()).toHaveAccessibleDescription(en.orderEdit.blocked[blockedBy]);
    },
  );

  it.each([
    ["closed", { allowed: false, blockedBy: "closed" }],
    ["unsupported", { allowed: false, blockedBy: "unsupported" }],
    ["not said why", { allowed: false }],
    ["a block this build does not know", { allowed: false, blockedBy: "moon" }],
    ["an older API", undefined],
  ])("%s: nothing at all", (_name, edit) => {
    expect.hasAssertions();
    show(edit === undefined ? {} : { edit });
    expect(link()).toBeNull();
    expect(item()).toBeNull();
  });

  it.each([
    { allowed: true, orderVersion: 3 },
    { allowed: false, blockedBy: "label" },
  ])("without orders:edit: neither the link nor the reason (%o)", (edit) => {
    expect.hasAssertions();
    show({ edit }, false);
    expect(link()).toBeNull();
    expect(item()).toBeNull();
  });

  it("in Arabic", () => {
    expect.hasAssertions();
    show({ edit: { allowed: false, blockedBy: "shipped" } }, true, ar);
    expect(item(ar)).toHaveAccessibleDescription(ar.orderEdit.blocked.shipped);
  });
});
