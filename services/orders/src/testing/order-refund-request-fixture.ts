import type { OrderRefundRequest } from "../domain/order-refund-request";
import { id } from "./order-refund-fixture";

export const refundRequest = (
  n: number,
  overrides: Partial<OrderRefundRequest> = {},
): OrderRefundRequest => ({
  id: id(n),
  orderId: id(90),
  refundKey: `${id(90)}:order-refund:${id(n)}`,
  state: "open",
  amountMinor: 1_500,
  shippingMinor: 500,
  currency: "EGP",
  reason: "damaged box",
  notifyCustomer: true,
  actorId: "staff-1",
  createdAt: new Date(n * 1_000),
  settledAt: null,
  lines: [
    { orderItemId: id(71), from: "unfulfilled", quantity: 1, amountMinor: 600 },
    { orderItemId: id(72), from: "fulfilled", quantity: 2, amountMinor: 400 },
  ],
  ...overrides,
});
