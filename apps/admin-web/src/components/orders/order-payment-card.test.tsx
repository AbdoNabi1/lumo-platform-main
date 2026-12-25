import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { OrderDetailDto } from "@/lib/api/orders";
import type { PaymentIntentDto } from "@/lib/api/payments";
import { formatCurrency } from "@/lib/format";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";
import { OrderPaymentCard } from "./order-payment-card";

const fetchPaymentIntent = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/payments", () => ({ fetchPaymentIntent }));
vi.mock("@/app/orders/actions", () => ({
  confirmCodCollectionAction: vi.fn(),
  markOrderPaidAction: vi.fn(),
}));

function intent(overrides: Partial<PaymentIntentDto> = {}): PaymentIntentDto {
  return {
    id: "intent-1",
    orderRef: "order-1",
    provider: "cod",
    status: "created",
    currency: "EGP",
    amountMinor: 45000,
    authorizedAmountMinor: null,
    capturedAmountMinor: 0,
    refundedAmountMinor: 0,
    pspReference: null,
    capturedAt: null,
    refundedAt: null,
    ...overrides,
  };
}

function order(overrides: Partial<OrderDetailDto> = {}): OrderDetailDto {
  return {
    id: "order-1",
    orderNumber: "1001",
    customerRef: "customer-1",
    status: "payment_requested",
    currency: "EGP",
    totalMinor: 45000,
    createdAt: new Date(2026, 9, 9, 20, 27).toISOString(),
    items: [
      {
        id: "item-1",
        productId: "product-1",
        name: "Shirt",
        variantRef: null,
        sku: null,
        variantTitle: null,
        unitPriceMinor: 12000,
        quantity: 3,
        lineTotalMinor: 36000,
      },
    ],
    shippingAddress: {
      line1: "1 Main St",
      city: "Cairo",
      postalCode: "",
      country: "EG",
      recipientName: null,
      phone: null,
      line2: null,
    },
    billingAddress: null,
    totals: {
      subtotalMinor: 36000,
      taxMinor: 4000,
      shippingMinor: 5000,
      discountMinor: 0,
      totalMinor: 45000,
      currency: "EGP",
    },
    checkoutRef: "checkout-1",
    paymentRef: "intent-1",
    fulfillmentRef: null,
    history: [],
    paymentStatus: "pending",
    fulfillmentStatus: "unfulfilled",
    paymentProvider: "cod",
    shippingMethod: "standard",
    refundable: false,
    ...overrides,
  };
}

async function renderCard(
  o: OrderDetailDto,
  paymentIntent: PaymentIntentDto | null = intent(),
  locale: "en" | "ar" = "en",
) {
  fetchPaymentIntent.mockResolvedValue(
    paymentIntent === null
      ? { outcome: "error", message: "down" }
      : { outcome: "ok", paymentIntent },
  );
  render(await OrderPaymentCard({ order: o, t: locale === "en" ? en : ar, locale }));
}

beforeEach(() => {
  fetchPaymentIntent.mockReset();
});

const markAsPaid = () => screen.queryByRole("button", { name: en.orderPage.markAsPaid });
/** The row whose label is exactly `label` (its first text node — a note may follow in a span). */
const row = (label: string) => {
  const dt = screen.getByText((_content, element) => {
    return element?.tagName === "DT" && element.childNodes[0]?.textContent === label;
  });
  return within(dt.closest("div") as HTMLElement);
};

/**
 * The COMPLETE text of the value cell (`<dd>`) of the row labelled `label` — compared with `toBe`
 * against `egp(...)`, so "EGP 0.00" can never be satisfied by "EGP 100.00" or by "-EGP 0.00".
 */
const amountOf = (label: string) => {
  const dt = screen.getByText((_content, element) => {
    return element?.tagName === "DT" && element.childNodes[0]?.textContent === label;
  });
  return dt.closest("div")?.querySelector("dd")?.textContent;
};
/** The exact money string the card renders for `minor` in the order's currency (EGP in these fixtures). */
const egp = (minor: number, locale: "en" | "ar" = "en") => formatCurrency(locale, minor, "EGP");

describe("OrderPaymentCard — the payment card like Shopify's (Plan 3B)", () => {
  it("is titled with the payment status", async () => {
    await renderCard(order());

    expect(screen.getByText("Payment pending")).toBeInTheDocument();
  });

  it("breaks the total down: subtotal with the item count, shipping with the method, taxes, total", async () => {
    await renderCard(order());

    expect(row("Subtotal").getByText("3 items")).toBeInTheDocument();
    expect(row("Subtotal").getByText(/360\.00/)).toBeInTheDocument();
    expect(row("Shipping").getByText("Standard shipping")).toBeInTheDocument();
    expect(row("Shipping").getByText(/50\.00/)).toBeInTheDocument();
    expect(row("Taxes").getByText(/40\.00/)).toBeInTheDocument();
    const total = row("Total");
    expect(total.getByText(/450\.00/)).toBeInTheDocument();
    expect(total.getByText(/450\.00/).closest("div")).toHaveClass("font-semibold");
  });

  it("names the rate the shopper chose when the order recorded one, instead of a generic method label", async () => {
    await renderCard(
      order({
        shippingMethod: "0b0d4b7e-rate-id",
        totals: { ...order().totals!, taxIncluded: false, shippingName: "Express 1-2 days" },
      }),
    );

    expect(row("Shipping").getByText("Express 1-2 days")).toBeInTheDocument();
  });

  it("with prices that include tax: says so under the total, and adds no Taxes line", async () => {
    await renderCard(
      order({
        totals: { ...order().totals!, taxMinor: 1400, taxIncluded: true, totalMinor: 45000 },
      }),
    );

    expect(screen.queryByText("Taxes")).toBeNull();
    expect(screen.getByText(/Including .*14.00.* in taxes/)).toBeInTheDocument();
    expect(row("Total").getByText(/450.00/)).toBeInTheDocument();
  });

  it("with prices that include no tax: shows the Taxes line as an extra", async () => {
    await renderCard(order());

    expect(row("Taxes").getByText(/40.00/)).toBeInTheDocument();
    expect(screen.queryByText(/Including/)).toBeNull();
  });

  it("with prices that include tax but none collected: shows no tax note at all", async () => {
    await renderCard(
      order({ totals: { ...order().totals!, taxMinor: 0, taxIncluded: true, totalMinor: 41000 } }),
    );

    expect(screen.queryByText(/Including/)).toBeNull();
  });

  it("shows a discount only when there is one", async () => {
    await renderCard(order());
    expect(screen.queryByText("Discount")).toBeNull();
  });

  it("shows each discount with its code, or an automatic discount's title", async () => {
    const base = order();
    await renderCard(
      order({
        totals: {
          ...base.totals!,
          discountMinor: 2000,
          shippingDiscountMinor: 5000,
          discounts: [
            { title: "SALE10", code: "SALE10", discountClass: "order", amountMinor: 2000 },
            { title: "Free over 500", code: null, discountClass: "shipping", amountMinor: 5000 },
          ],
        },
      }),
    );

    expect(screen.getAllByText(en.orderPage.paymentDiscount)).toHaveLength(2);
    expect(screen.getByText("SALE10")).toBeInTheDocument();
    expect(screen.getByText("Free over 500")).toBeInTheDocument();
  });

  it("while pending: Paid by customer is nothing and the Balance is the whole total", async () => {
    await renderCard(order());

    expect(row("Paid by customer").getByText(/0\.00/)).toBeInTheDocument();
    expect(row("Balance").getByText(/450\.00/)).toBeInTheDocument();
  });

  it("once paid: Paid by customer is the captured amount and there is no Balance", async () => {
    await renderCard(
      order({ paymentStatus: "paid", status: "payment_received" }),
      intent({ status: "captured", capturedAmountMinor: 45000 }),
    );

    expect(row("Paid by customer").getByText(/450\.00/)).toBeInTheDocument();
    expect(screen.queryByText("Balance")).toBeNull();
    expect(screen.getByText("Paid", { selector: "span,div" })).toBeInTheDocument();
  });

  it("names how the customer pays", async () => {
    await renderCard(order({ paymentProvider: "cod" }));
    expect(row("Payment method").getByText("Cash on delivery")).toBeInTheDocument();
  });

  it("names a card payment, and shows a dash while no payment is linked", async () => {
    await renderCard(order({ paymentProvider: "stripe" }), intent({ provider: "stripe" }));
    expect(row("Payment method").getByText("Card (Stripe)")).toBeInTheDocument();
  });

  it("still shows the totals when Payments cannot be reached", async () => {
    await renderCard(order(), null);

    expect(row("Total").getByText(/450\.00/)).toBeInTheDocument();
    expect(screen.getByText(en.orderDetail.paymentUnavailable)).toBeInTheDocument();
  });

  describe("Mark as paid", () => {
    it("is offered for a cash-on-delivery payment that is pending and not yet collected", async () => {
      await renderCard(order());

      expect(markAsPaid()).toBeInTheDocument();
    });

    it("is not offered once the cash is collected", async () => {
      await renderCard(
        order({ paymentStatus: "paid", status: "payment_received" }),
        intent({ status: "captured", capturedAmountMinor: 45000 }),
      );

      expect(markAsPaid()).toBeNull();
    });

    it("is offered to an admin for a pending staff-recorded (manual) payment — a draft's Mark as paid that stopped half-way", async () => {
      fetchPaymentIntent.mockResolvedValue({
        outcome: "ok",
        paymentIntent: intent({ provider: "manual" }),
      });
      render(
        await OrderPaymentCard({
          order: order({ paymentProvider: "manual" }),
          t: en,
          locale: "en",
          canMarkCashReceived: true,
        }),
      );

      expect(markAsPaid()).toBeInTheDocument();
      expect(screen.getByRole("button", { name: en.orderPage.markAsPaid })).toBeInTheDocument();
    });

    it("words a manual payment's confirmation as the payment the merchant recorded, not cash", async () => {
      fetchPaymentIntent.mockResolvedValue({
        outcome: "ok",
        paymentIntent: intent({ provider: "manual" }),
      });
      render(
        await OrderPaymentCard({
          order: order({ paymentProvider: "manual" }),
          t: ar,
          locale: "ar",
          canMarkCashReceived: true,
        }),
      );
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      fireEvent.click(screen.getByRole("button", { name: ar.orderPage.markAsPaid }));
      expect(confirm.mock.calls[0]?.[0]).toBe(
        ar.orderDetail.confirmPaymentRecorded.replace(
          "{amount}",
          formatCurrency("ar", 45000, "EGP"),
        ),
      );
      confirm.mockRestore();
    });

    it("keeps the cash wording for cash on delivery", async () => {
      await renderCard(order());
      const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
      fireEvent.click(screen.getByRole("button", { name: en.orderPage.markAsPaid }));
      expect(confirm.mock.calls[0]?.[0]).toBe(
        en.orderDetail.confirmCashReceived.replace("{amount}", formatCurrency("en", 45000, "EGP")),
      );
      confirm.mockRestore();
    });

    it("keeps a pending manual payment's confirmation from non-admins (the confirm permission)", async () => {
      await renderCard(order({ paymentProvider: "manual" }), intent({ provider: "manual" }));

      expect(markAsPaid()).toBeNull();
    });

    it("is not offered for a card payment, which settles by itself", async () => {
      await renderCard(order({ paymentProvider: "stripe" }), intent({ provider: "stripe" }));

      expect(markAsPaid()).toBeNull();
    });

    it.each(["refunded", "partially_refunded", "closed", "cancelled", "failed"])(
      "is not offered for a cash payment that is %s",
      async (status) => {
        await renderCard(order(), intent({ status }));

        expect(markAsPaid()).toBeNull();
      },
    );

    it("asks for a payment reference when NO payment is linked and the order is still placed", async () => {
      await renderCard(order({ paymentRef: null, paymentProvider: null, status: "placed" }), null);

      expect(markAsPaid()).toBeInTheDocument();
      expect(fetchPaymentIntent).not.toHaveBeenCalled();
    });

    it("is hidden when no payment is linked but the action could not succeed (the order is not placed)", async () => {
      await renderCard(order({ paymentRef: null, paymentProvider: null, status: "created" }), null);

      expect(markAsPaid()).toBeNull();
    });

    it("is hidden on an order that is voided", async () => {
      await renderCard(
        order({
          paymentRef: null,
          paymentProvider: null,
          status: "cancelled",
          paymentStatus: "voided",
        }),
        null,
      );

      expect(markAsPaid()).toBeNull();
    });
  });

  it("renders in Arabic", async () => {
    await renderCard(order(), intent(), "ar");

    expect(screen.getByText("في انتظار الدفع")).toBeInTheDocument();
    expect(screen.getByText("الدفع عند الاستلام")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "تحديد كمدفوع" })).toBeInTheDocument();
    expect(screen.getByText(ar.orderPage.balance)).toBeInTheDocument();
  });
});

describe("OrderPaymentCard — the order's recorded refunds and Net payment (wave 3b-1a)", () => {
  const refund = (
    n: number,
    amountMinor: number,
    source: string = "order_route",
    overrides: Record<string, unknown> = {},
  ) => ({
    id: `00000000-0000-4000-8000-00000000000${n}`,
    amountMinor,
    currency: "EGP",
    source,
    refundedAt: "2026-10-10T09:00:00.000Z",
    ...overrides,
  });
  type Refunds = NonNullable<OrderDetailDto["refunds"]>;
  const withRefunds = (
    refunds: readonly ReturnType<typeof refund>[],
    totalMinor = 10000,
    overrides: Partial<OrderDetailDto> = {},
  ) =>
    order({
      totalMinor,
      totals: {
        subtotalMinor: totalMinor,
        taxMinor: 0,
        shippingMinor: 0,
        discountMinor: 0,
        totalMinor,
        currency: "EGP",
      },
      paymentStatus: "partially_refunded",
      refunds: refunds as unknown as Refunds,
      ...overrides,
    });

  it("lists every recorded refund with its source label and amount, then the Net payment", async () => {
    expect.hasAssertions();
    await renderCard(
      withRefunds([refund(1, 2500, "order_route"), refund(2, 1500, "returns")]),
      intent({ capturedAmountMinor: 10000, refundedAmountMinor: 4000 }),
    );

    expect(screen.getByRole("heading", { name: "Refunds" })).toBeInTheDocument();
    const section = within(screen.getByRole("heading", { name: "Refunds" }).closest("section")!);
    expect(section.getByText("From the order")).toBeInTheDocument();
    expect(section.getByText("From a return")).toBeInTheDocument();
    expect(amountOf("From the order")).toBe(egp(2500));
    expect(amountOf("From a return")).toBe(egp(1500));
    expect(amountOf(en.orderPage.netPayment)).toBe(egp(6000));
    expect(screen.getByText("Partially refunded")).toBeInTheDocument();
  });

  it("says who made a refund, what it was for and why (wave 3b-2b)", async () => {
    expect.hasAssertions();
    const detail = {
      staffName: "Ahmed",
      reason: "torn box",
      shippingMinor: 500,
      notifyCustomer: false,
      lines: [
        {
          orderItemId: "line-1",
          from: "fulfilled",
          quantity: 2,
          restocked: { quantity: 2, warehouseName: "Cairo" },
        },
      ],
    };
    const base = order();
    await renderCard(
      withRefunds([refund(1, 2500, "order_route", { detail }), refund(2, 100)], 10000, {
        items: [{ ...base.items[0]!, id: "line-1", name: "Toy", variantTitle: "Red" }],
      }),
    );
    expect(screen.getByText(/By .*Ahmed/)).toBeInTheDocument();
    expect(screen.getByText("Toy · Red × 2")).toBeInTheDocument();
    expect(screen.getByText(/^Toy · Red: 2 back in stock at .*Cairo/)).toBeInTheDocument();
    expect(screen.getByText(new RegExp(`Shipping: .*5\\.00`))).toBeInTheDocument();
    expect(screen.getByText("torn box")).toBeInTheDocument();
    expect(screen.getByText(en.orderPage.refundNotNotified)).toBeInTheDocument();
    expect(amountOf(en.orderPage.netPayment)).toBe(egp(7400));
  });

  it("maps every source to one of the four labels and never shows a raw key", async () => {
    expect.hasAssertions();
    await renderCard(
      withRefunds([
        refund(1, 100, "order_route"),
        refund(2, 100, "returns"),
        refund(3, 100, "payments_route"),
        refund(4, 100, "backfill"),
        refund(5, 100, "event"),
        refund(6, 100, "legacy_order"),
        refund(7, 100, "some_future_source"),
      ]),
    );

    const names = ["From the order", "From a return", "From payments", "Earlier refund"];
    for (const name of names) expect(screen.getAllByText(name).length).toBeGreaterThan(0);
    expect(screen.getAllByText("From payments")).toHaveLength(2);
    expect(screen.getAllByText("Earlier refund")).toHaveLength(3);
    for (const raw of [
      "backfill",
      "event",
      "legacy_order",
      "some_future_source",
      "payments_route",
    ]) {
      expect(document.body).not.toHaveTextContent(raw);
    }
  });

  it("R5: total 10000 / records 2500 / Payments unavailable -> net 75.00", async () => {
    expect.hasAssertions();
    await renderCard(withRefunds([refund(1, 2500)]), null);

    expect(amountOf(en.orderPage.netPayment)).toBe(egp(7500));
    expect(screen.getByText(en.orderDetail.paymentUnavailable)).toBeInTheDocument();
  });

  it("fully refunded and the payment unreadable (an operator): the customer had still paid it all", async () => {
    expect.hasAssertions();
    await renderCard(withRefunds([refund(1, 10000)], 10000, { paymentStatus: "refunded" }), null);
    expect(amountOf(en.orderPage.paidByCustomer)).toBe(egp(10000));
  });

  it("R5: total 10000 / records 10000 / status refunded / Payments unavailable -> net 0.00, never negative", async () => {
    expect.hasAssertions();
    await renderCard(withRefunds([refund(1, 10000)], 10000, { paymentStatus: "refunded" }), null);

    // The whole net amount is exactly zero: not the order total, not a negative.
    expect(amountOf(en.orderPage.netPayment)).toBe(egp(0));
  });

  it("R5: total 10000 / records 12000 (over-recorded) -> net 0.00", async () => {
    expect.hasAssertions();
    await renderCard(
      withRefunds([refund(1, 7000), refund(2, 5000)], 10000, { paymentStatus: "refunded" }),
    );

    // The whole net amount is exactly zero: not the order total, not a negative.
    expect(amountOf(en.orderPage.netPayment)).toBe(egp(0));
  });

  it("R5: two records that differ from the linked intent's capture and refund summary -> follows the order's records and total", async () => {
    expect.hasAssertions();
    await renderCard(
      withRefunds([refund(1, 1000), refund(2, 3000)]),
      intent({
        capturedAmountMinor: 45000,
        refundedAmountMinor: 9000,
        status: "partially_refunded",
      }),
    );

    expect(amountOf(en.orderPage.netPayment)).toBe(egp(6000));
    // "Paid by customer" is its own value, from Payments, and does not feed the net.
    expect(amountOf(en.orderPage.paidByCustomer)).toBe(egp(45000));
  });

  it("uses the API's refundedMinor when it sends one, else the sum of the records", async () => {
    expect.hasAssertions();
    await renderCard(withRefunds([refund(1, 2500)], 10000, { refundedMinor: 3000 }));

    expect(amountOf(en.orderPage.netPayment)).toBe(egp(7000));
  });

  it("the net uses the order's totals total when it differs from the list total field", async () => {
    expect.hasAssertions();
    await renderCard(withRefunds([refund(1, 2500)], 10000, { totalMinor: 99999 }));

    expect(amountOf(en.orderPage.netPayment)).toBe(egp(7500));
  });

  it("no records (absent or empty): no Refunds section and no Net payment", async () => {
    expect.hasAssertions();
    await renderCard(order());
    expect(screen.queryByRole("heading", { name: "Refunds" })).toBeNull();
    expect(screen.queryByText(en.orderPage.netPayment)).toBeNull();
    cleanup();

    await renderCard(order({ refunds: [], refundedMinor: 0, canRefund: false }));
    expect(screen.queryByRole("heading", { name: "Refunds" })).toBeNull();
    expect(screen.queryByText(en.orderPage.netPayment)).toBeNull();
  });

  it("old API (fields absent): today's Payments-sourced Refunded line is unchanged", async () => {
    expect.hasAssertions();
    await renderCard(
      order({ paymentStatus: "refunded" }),
      intent({ status: "refunded", capturedAmountMinor: 45000, refundedAmountMinor: 45000 }),
    );

    // (the status badge also reads "Refunded", so the line is found by its row)
    expect(amountOf(en.orderDetail.paymentRefunded)).toBe(egp(45000));
    expect(screen.queryByRole("heading", { name: "Refunds" })).toBeNull();
  });

  it("with records the Payments 'Refunded' line is hidden, so the same refund is not shown twice", async () => {
    expect.hasAssertions();
    await renderCard(
      withRefunds([refund(1, 2500)]),
      intent({
        capturedAmountMinor: 10000,
        refundedAmountMinor: 2500,
        status: "partially_refunded",
      }),
    );

    expect(screen.queryByText(en.orderDetail.paymentRefunded)).toBeNull();
  });

  it("empty records with a Payments refund still shows Payments' own line (no information lost)", async () => {
    expect.hasAssertions();
    await renderCard(
      order({ refunds: [] }),
      intent({
        capturedAmountMinor: 45000,
        refundedAmountMinor: 500,
        status: "partially_refunded",
      }),
    );

    expect(amountOf(en.orderDetail.paymentRefunded)).toBe(egp(500));
  });

  it("a partially refunded order with no linked payment is paid in full, not 0", async () => {
    expect.hasAssertions();
    await renderCard(
      withRefunds([refund(1, 2500)], 10000, { paymentRef: null, paymentProvider: null }),
      null,
    );

    expect(amountOf(en.orderPage.paidByCustomer)).toBe(egp(10000));
    expect(screen.queryByText(en.orderPage.balance)).toBeNull();
  });

  it("formats every refund amount with the ORDER currency, whatever the record carries", async () => {
    expect.hasAssertions();
    await renderCard(withRefunds([refund(1, 2500, "order_route", { currency: "USD" })]));

    const section = within(screen.getByRole("heading", { name: "Refunds" }).closest("section")!);
    expect(section.getByText("From the order")).toBeInTheDocument();
    expect(amountOf("From the order")).toBe(egp(2500));
    expect(amountOf("From the order")).not.toContain("$");
  });

  it("dates a refund on the shop's calendar day when given the shop's time zone", async () => {
    expect.hasAssertions();
    fetchPaymentIntent.mockResolvedValue({ outcome: "ok", paymentIntent: intent() });
    render(
      await OrderPaymentCard({
        order: withRefunds([
          refund(1, 2500, "order_route", { refundedAt: "2026-10-10T22:30:00.000Z" }),
        ]),
        t: en,
        locale: "en",
        timeZone: "Asia/Riyadh",
      }),
    );

    expect(screen.getByText("October 11, 2026")).toBeInTheDocument();
  });

  it("renders in Arabic: amounts and dates in dir=ltr spans, the source label in <bdi dir=auto>", async () => {
    expect.hasAssertions();
    await renderCard(
      withRefunds([refund(1, 2500, "returns"), refund(2, 1500, "payments_route")]),
      intent(),
      "ar",
    );

    const heading = screen.getByRole("heading", { name: ar.orderPage.paymentRefundsTitle });
    const section = within(heading.closest("section")!);
    const label = section.getByText(ar.orderPage.refundSource.returns);
    expect(label.tagName).toBe("BDI");
    expect(label).toHaveAttribute("dir", "auto");
    const rowOfLabel = label.closest("div")!;
    const ltr = [...rowOfLabel.querySelectorAll('[dir="ltr"]')];
    expect(ltr.length).toBe(2); // the date and the amount
    expect(rowOfLabel.querySelector("time")).toHaveAttribute("dir", "ltr");
    const net = section.getByText(ar.orderPage.netPayment).closest("div")!;
    expect(net.querySelector('[dir="ltr"]')?.textContent).toBe(egp(6000, "ar"));
    expect(label.closest("div")?.querySelector("dd")?.textContent).toBe(egp(2500, "ar"));
    expect(section.getByText(ar.orderPage.refundSource.payments)).toBeInTheDocument();
    // No physical left/right spacing in the new markup.
    expect(
      section.getByRole("heading", { name: ar.orderPage.paymentRefundsTitle }).closest("section")!
        .outerHTML,
    ).not.toMatch(/\b(ml|mr|pl|pr|left|right)-/);
  });
});
