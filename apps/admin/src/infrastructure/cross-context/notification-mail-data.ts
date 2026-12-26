import type { Order, OrderEditSnapshot } from "@platform/orders";

/**
 * Wave 2b: what the order mails keep on a notification row. Order facts only: the order number, the
 * currency, the totals and the lines (product names and prices), plus the bare customer reference.
 * No address, no name, no email, no body (ADR-0006). The recipient's address and name are read when
 * the mail is sent.
 */
export interface MailLine {
  readonly name: string;
  readonly variantTitle: string | null;
  readonly quantity: number;
  readonly unitAmountMinor: number;
}

export interface MailTotals {
  readonly subtotalMinor?: number;
  readonly discountMinor?: number;
  readonly shippingMinor?: number;
  readonly taxMinor?: number;
  /** True when the tax is inside the prices: it is shown, but it is not part of the sum. */
  readonly taxIncluded?: boolean;
  readonly totalMinor: number;
}

/** `taxIncluded` is kept only when it is true: rows without it read as they always did. */
export function orderJson(lines: readonly MailLine[], totals: MailTotals): string {
  const { taxIncluded, ...amounts } = totals;
  return JSON.stringify({ lines, ...amounts, ...(taxIncluded === true ? { taxIncluded } : {}) });
}

/** An order's stored totals as the rows of a mail show them: shipping is what the shopper pays, so they add up. */
function mailTotals(totals: {
  readonly subtotalMinor: number;
  readonly discountMinor: number;
  readonly shippingMinor: number;
  readonly shippingDiscountMinor: number;
  readonly taxMinor: number;
  readonly taxIncluded: boolean;
  readonly totalMinor: number;
}): MailTotals {
  return {
    totalMinor: totals.totalMinor,
    subtotalMinor: totals.subtotalMinor,
    discountMinor: totals.discountMinor,
    shippingMinor: totals.shippingMinor - totals.shippingDiscountMinor,
    taxMinor: totals.taxMinor,
    taxIncluded: totals.taxIncluded,
  };
}

function mailVariables(
  order: { readonly number: string; readonly currency: string; readonly customerRef: string },
  lines: readonly MailLine[],
  totals: MailTotals,
): Record<string, string> {
  return {
    order_number: order.number,
    currency: order.currency,
    total_minor: String(totals.totalMinor),
    customer_ref: order.customerRef,
    order_json: orderJson(lines, totals),
  };
}

export function orderMailVariables(order: Order): Record<string, string> {
  const { totals, currency, customerRef } = order;
  const lines: MailLine[] = order.items.map((item) => ({
    name: item.snapshot.name,
    variantTitle: item.snapshot.variantTitle ?? null,
    quantity: item.quantity,
    unitAmountMinor: item.snapshot.unitPrice.amountMinor,
  }));
  return mailVariables(
    { number: order.orderNumber.value, currency, customerRef },
    lines,
    totals === undefined ? { totalMinor: order.totalAmount().amountMinor } : mailTotals(totals),
  );
}

/** Wave 3b-4b: the same variables from what an edit saved. No discount name, no reason, no actor. */
export function editedOrderMailVariables(
  orderNumber: string,
  customerRef: string,
  saved: OrderEditSnapshot,
): Record<string, string> {
  return mailVariables(
    { number: orderNumber, currency: saved.currency, customerRef },
    saved.lines.map((line) => ({
      name: line.name,
      variantTitle: line.variantTitle,
      quantity: line.quantity,
      unitAmountMinor: line.unitPriceMinor,
    })),
    mailTotals(saved),
  );
}
