import type { RefundContextDto, RefundContextLine } from "./refund-context";

/** Test-only: 3 toys at 10.00, two not shipped and one shipped, shipping 5.00. */
export const REFUND_ORDER_ID = "0a000000-0000-4000-8000-00000000000a";
export const REFUND_LINE_ID = "0b000000-0000-4000-8000-00000000000b";

export const refundLine = (over: Partial<RefundContextLine> = {}): RefundContextLine => ({
  orderItemId: REFUND_LINE_ID,
  name: "Toy",
  variantTitle: "Red",
  unitPriceMinor: 1000,
  ordered: 3,
  netMinor: 3000,
  refunded: 0,
  unfulfilled: 2,
  fulfilled: 1,
  inOpenFulfilment: 0,
  onReturn: 0,
  exact: true,
  ...over,
});

export const refundContext = (over: Partial<RefundContextDto> = {}): RefundContextDto => ({
  refundUiVersion: "w3b2b",
  orderId: REFUND_ORDER_ID,
  orderNumber: "1001",
  currency: "EGP",
  provider: "paymob",
  refundableMinor: 3500,
  canRefund: true,
  estimated: false,
  shipping: { paidMinor: 500, refundedMinor: 0 },
  lines: [refundLine()],
  ...over,
});
