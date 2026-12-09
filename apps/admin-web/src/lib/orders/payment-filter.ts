/**
 * Client-safe values for the order money record (wave 3b-1a). Pure data: it imports nothing, so a
 * `"use client"` component may take these VALUES from here (or from `lib/api/orders`, which only
 * re-exports them for server callers) without dragging `next/headers` into the browser bundle.
 */

/** The one payment-status filter the list screen offers; the API accepts exactly this value. */
export const PAYMENT_STATUS_FILTER = "partially_refunded";
export type OrderPaymentStatusFilter = typeof PAYMENT_STATUS_FILTER;

/** The URL parameter that carries the filter (page, tabs, toolbar, export). */
export const PAYMENT_STATUS_PARAM = "paymentStatus";

/** Anything that is not exactly the one supported value is no filter — never forwarded to the API. */
export function parsePaymentStatusFilter(
  value: string | null | undefined,
): OrderPaymentStatusFilter | undefined {
  return value === PAYMENT_STATUS_FILTER ? PAYMENT_STATUS_FILTER : undefined;
}

/**
 * Where a recorded refund came from, as the API names it (the committed T4 DTO sends exactly these
 * four). A source the web does not know — a future one, or the plan's retired `event` / `legacy_order` —
 * is mapped by `refund-source-label.ts`, never shown raw.
 */
export const ORDER_REFUND_SOURCES = [
  "order_route",
  "returns",
  "payments_route",
  "backfill",
] as const;
export type OrderRefundSource = (typeof ORDER_REFUND_SOURCES)[number];
