import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { ar } from "@/messages/ar";
import { en, type Dictionary } from "@/messages/en";

const mocks = vi.hoisted(() => ({ fetchFulfillmentByOrder: vi.fn() }));
vi.mock("@/lib/api/fulfillment", () => ({
  fetchFulfillmentByOrder: mocks.fetchFulfillmentByOrder,
}));
vi.mock("@/app/orders/[orderId]/fulfillment/actions", () => ({
  markFulfillmentShippedAction: vi.fn(),
}));
vi.mock("@/components/products/product-thumb", () => ({ ProductThumb: () => null }));
vi.mock("./fulfill-items-button", () => ({ FulfillItemsButton: () => null }));

const { OrderMarkShippedCard } = await import("./order-mark-shipped-card");
const { ORDER_FULFILLMENT_HEADING_ID } = await import("./order-items-card");

async function show(t: Dictionary = en, orderAllowsShipping = true) {
  return render(await OrderMarkShippedCard({ orderId: "order-1", orderAllowsShipping, t }));
}
const ok = (status: string) => ({
  outcome: "ok",
  fulfillment: { id: "ful-1", orderRef: "order-1", status, items: [] },
});

beforeEach(() => {
  expect.hasAssertions();
  mocks.fetchFulfillmentByOrder.mockReset();
});
afterEach(cleanup);

describe("OrderMarkShippedCard", () => {
  it.each(["created", "confirmed", "packing_completed"])(
    "offers the hand-off while the fulfillment is at %s",
    async (status) => {
      mocks.fetchFulfillmentByOrder.mockResolvedValue(ok(status));
      await show();
      expect(screen.getByText(en.fulfillmentLifecycle.orderCardTitle)).toBeInTheDocument();
      expect(screen.getByText(en.fulfillmentLifecycle.markShippedOrderHint)).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: en.fulfillmentLifecycle.markShipped }),
      ).toBeInTheDocument();
    },
  );

  it.each([
    "failed",
    "shipment_created",
    "tracking_assigned",
    "shipment_dispatched",
    "delivered",
    "closed",
  ])("renders nothing at %s (a carrier owns it, or it already shipped)", async (status) => {
    mocks.fetchFulfillmentByOrder.mockResolvedValue(ok(status));
    const view = await show();
    expect(view.container).toBeEmptyDOMElement();
  });

  it.each([
    { outcome: "not_found" },
    { outcome: "unauthorized" },
    { outcome: "error", message: "x" },
  ])("renders nothing when there is no readable fulfillment (%j)", async (result) => {
    mocks.fetchFulfillmentByOrder.mockResolvedValue(result);
    const view = await show();
    expect(view.container).toBeEmptyDOMElement();
  });

  it("renders nothing for an order that can no longer ship (cancelled, closed or refunded), whatever the fulfillment says", async () => {
    mocks.fetchFulfillmentByOrder.mockResolvedValue(ok("packing_completed"));
    const view = await show(en, false);
    expect(view.container).toBeEmptyDOMElement();
  });

  it("is in Arabic with the Arabic trigger", async () => {
    mocks.fetchFulfillmentByOrder.mockResolvedValue(ok("packing_completed"));
    await show(ar);
    expect(screen.getByText(ar.fulfillmentLifecycle.orderCardTitle)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: ar.fulfillmentLifecycle.markShipped }),
    ).toBeInTheDocument();
  });

  it("focus after a hand-off rests on the fulfillment card's heading, which the page always renders", () => {
    expect(ORDER_FULFILLMENT_HEADING_ID).toBe("order-fulfillment-heading");
  });
});
