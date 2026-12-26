import { afterEach, describe, expect, it } from "vitest";
import type { OrderEdit, OrderEditSnapshot } from "@platform/orders";
import { OrderEditedNotificationAdapter } from "./order-edited-notification.adapter";
import { fakeNotifier, spyLogger } from "./testing/notification-test-support";

/** Wave 3b-4b: the mail about an edited order is built from what that edit saved, and nothing else. */
const line = {
  orderItemId: "i-1",
  productRef: "p-1",
  variantRef: "v-1",
  name: "Train",
  variantTitle: "Red",
  sku: "SKU-1",
  unitPriceMinor: 25_000,
  quantity: 3,
  discountMinor: 7_500,
};
const after: OrderEditSnapshot = {
  lines: [line],
  subtotalMinor: 75_000,
  discountMinor: 7_500,
  shippingMinor: 5_000,
  shippingDiscountMinor: 5_000,
  taxMinor: 8_289,
  taxIncluded: true,
  totalMinor: 67_500,
  currency: "EGP",
  customDiscount: {
    valueType: "percentage",
    value: 10,
    reason: "DISCOUNT-SECRET",
    amountMinor: 7_500,
  },
};
const edit: OrderEdit = {
  attemptId: "attempt-1",
  orderId: "order-7",
  actorId: "staff-SECRET",
  reason: "EDIT-SECRET",
  before: { ...after, totalMinor: 1 },
  after,
  createdAt: new Date("2026-12-26T10:00:00.000Z"),
};
const input = { tenantId: "t1", orderNumber: "#1042", customerRef: "cust-1", edit };

describe("OrderEditedNotificationAdapter", () => {
  let log: ReturnType<typeof spyLogger> | undefined;
  afterEach(() => log?.restore());

  it("one order_updated per attempt, with the saved lines and totals and no staff fact", async () => {
    expect.hasAssertions();
    const { notifier, requests } = fakeNotifier();
    await new OrderEditedNotificationAdapter(notifier).edited(input);
    expect(requests).toEqual([
      {
        tenantId: "t1",
        template: "order_updated",
        eventKey: "order-7:attempt-1",
        sourceRef: "orders:#1042",
        recipientRef: "cust-1",
        variables: {
          order_number: "#1042",
          currency: "EGP",
          total_minor: "67500",
          customer_ref: "cust-1",
          order_json: expect.any(String) as string,
        },
      },
    ]);
    expect(JSON.parse(requests[0]?.variables["order_json"] ?? "")).toEqual({
      lines: [{ name: "Train", variantTitle: "Red", quantity: 3, unitAmountMinor: 25_000 }],
      totalMinor: 67_500,
      subtotalMinor: 75_000,
      discountMinor: 7_500,
      shippingMinor: 0,
      taxMinor: 8_289,
      taxIncluded: true,
    });
    expect(JSON.stringify(requests)).not.toContain("SECRET");
  });

  it("never rejects; a failing or refusing notifier is logged under its trigger", async () => {
    expect.hasAssertions();
    log = spyLogger();
    for (const options of [{ throws: true }, { refuses: true }]) {
      const { notifier } = fakeNotifier(options);
      await expect(
        new OrderEditedNotificationAdapter(notifier).edited(input),
      ).resolves.toBeUndefined();
    }
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.dumped()).toContain("order_updated");
    expect(log.dumped()).not.toContain("SECRET");
  });
});
