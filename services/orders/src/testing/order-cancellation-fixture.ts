import type { OrderCancellation } from "../domain/order-cancellation";
import { id } from "./order-refund-fixture";

export const orderCancellation = (
  overrides: Partial<OrderCancellation> = {},
): OrderCancellation => ({
  orderId: id(90),
  attemptId: id(1),
  reason: "customer",
  note: "called to cancel",
  notifyCustomer: true,
  actorId: "staff-1",
  createdAt: new Date("2026-12-26T10:00:00.000Z"),
  ...overrides,
});
