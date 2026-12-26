import type { OrderEdit, OrderEditSnapshot } from "../domain/order-edit-record";
import { id } from "./order-refund-fixture";

export const orderEditSnapshotFixture = (
  overrides: Partial<OrderEditSnapshot> = {},
): OrderEditSnapshot => ({
  lines: [
    {
      orderItemId: id(1),
      productRef: "tee",
      variantRef: "tee-v",
      name: "Tee",
      variantTitle: "L",
      sku: "SKU-1",
      unitPriceMinor: 50_000,
      quantity: 2,
      discountMinor: 10_000,
    },
    {
      orderItemId: id(2),
      productRef: "old",
      variantRef: null,
      name: "Old",
      variantTitle: null,
      sku: null,
      unitPriceMinor: 100,
      quantity: 1,
      discountMinor: 0,
    },
  ],
  subtotalMinor: 100_100,
  discountMinor: 10_000,
  shippingMinor: 6_000,
  shippingDiscountMinor: 0,
  taxMinor: 0,
  taxIncluded: false,
  totalMinor: 96_100,
  currency: "EGP",
  customDiscount: null,
  ...overrides,
});

export const orderEdit = (overrides: Partial<OrderEdit> = {}): OrderEdit => ({
  attemptId: id(1),
  orderId: id(90),
  actorId: "staff-1",
  reason: "called",
  before: orderEditSnapshotFixture(),
  after: orderEditSnapshotFixture({ totalMinor: 46_100 }),
  createdAt: new Date("2026-12-26T10:00:00.000Z"),
  ...overrides,
});
