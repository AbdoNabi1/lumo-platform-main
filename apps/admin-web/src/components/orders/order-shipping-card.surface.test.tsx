import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import {
  fulfillmentDto,
  newApiOrder,
  oldApiOrder,
  partialFacts,
} from "@/lib/fulfillment/test-fixtures";
import { ar } from "@/messages/ar";
import { en } from "@/messages/en";

const mocks = vi.hoisted(() => ({
  legacy: vi.fn(),
  shipment: vi.fn(),
  load: vi.fn(),
}));
vi.mock("@/lib/api/fulfillment", () => ({ fetchFulfillmentByOrder: mocks.legacy }));
vi.mock("@/lib/api/shipping", () => ({ fetchShipmentByFulfillment: mocks.shipment }));
vi.mock("@/lib/fulfillment/shipment-surface", () => ({ loadShipmentsOfOrder: mocks.load }));

const { OrderShippingCard } = await import("./order-shipping-card");

const shipmentOf = (id: string, tracking: string) => ({
  id,
  fulfillmentRef: "x",
  status: "label_created",
  carrier: "Local",
  carrierService: null,
  trackingNumber: tracking,
  shippedAt: null,
  deliveredAt: null,
});

const show = async (order = newApiOrder({ partial: true, facts: partialFacts() })) =>
  render(await OrderShippingCard({ orderId: "order-1", order, t: en, locale: "en" }));

beforeEach(() => {
  expect.hasAssertions();
  mocks.legacy.mockReset();
  mocks.shipment.mockReset();
  mocks.load.mockReset();
});

describe("OrderShippingCard hosts", () => {
  it("an older API keeps the single newest-fulfilment read and never lists", async () => {
    mocks.legacy.mockResolvedValue({ outcome: "not_found" });
    await show(oldApiOrder());
    expect(mocks.legacy).toHaveBeenCalledWith("order-1");
    expect(mocks.load).not.toHaveBeenCalled();
    expect(screen.getByText(en.orderDetail.shippingNotYetFulfilled)).toBeInTheDocument();
  });

  it("a new API shows a summary for EACH fulfilment that has a shipment, numbered oldest first, never the newest only", async () => {
    mocks.load.mockResolvedValue({
      outcome: "ok",
      entries: [
        {
          fulfillment: fulfillmentDto({ id: "ful-1" }),
          shipment: { outcome: "ok", shipment: shipmentOf("s1", "TRK-1") },
        },
        { fulfillment: fulfillmentDto({ id: "ful-2" }), shipment: { outcome: "not_found" } },
        {
          fulfillment: fulfillmentDto({ id: "ful-3" }),
          shipment: { outcome: "ok", shipment: shipmentOf("s3", "TRK-3") },
        },
      ],
    });
    await show();
    expect(mocks.legacy).not.toHaveBeenCalled();
    expect(screen.getByText("TRK-1")).toBeInTheDocument();
    expect(screen.getByText("TRK-3")).toBeInTheDocument();
    expect(
      screen
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent)
        .filter((text) => text?.startsWith("Fulfillment")),
    ).toEqual(["Fulfillment 1", "Fulfillment 3"]);
    expect(screen.getByRole("link", { name: en.orderDetail.manageShipment })).toHaveAttribute(
      "href",
      "/orders/order-1/shipment",
    );
  });

  it.each([
    ["not_found", en.orderDetail.shippingUnavailable],
    ["error", en.orderDetail.shippingUnavailable],
    ["unauthorized", en.orderDetail.shippingUnavailable],
  ])("a %s list read is its own sentence, not 'no shipments'", async (outcome, text) => {
    mocks.load.mockResolvedValue({ outcome });
    await show();
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByText(en.orderDetail.shippingNotRequested)).toBeNull();
  });

  it("one failed shipment read is shown as unavailable beside the other shipments, not as 'no shipment'", async () => {
    mocks.load.mockResolvedValue({
      outcome: "ok",
      entries: [
        {
          fulfillment: fulfillmentDto({ id: "ful-1" }),
          shipment: { outcome: "error", message: "x" },
        },
        {
          fulfillment: fulfillmentDto({ id: "ful-2" }),
          shipment: { outcome: "ok", shipment: shipmentOf("s2", "TRK-2") },
        },
      ],
    });
    await show();
    expect(screen.getByText("TRK-2")).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent(en.orderDetail.shippingUnavailable);
  });

  it("fulfilments with no shipment at all say so (only when nothing failed)", async () => {
    mocks.load.mockResolvedValue({
      outcome: "ok",
      entries: [
        { fulfillment: fulfillmentDto({ id: "ful-1" }), shipment: { outcome: "not_found" } },
      ],
    });
    await show();
    expect(screen.getByText(en.orderDetail.shippingNotRequested)).toBeInTheDocument();
  });

  it.each([
    ["en", en],
    ["ar", ar],
  ] as const)(
    "T3-4 (%s): a missing list route is UNAVAILABLE; only a successful empty list is 'not fulfilled yet'",
    async (locale, t) => {
      const render404 = async (outcome: unknown) => {
        mocks.load.mockResolvedValue(outcome);
        return render(
          await OrderShippingCard({
            orderId: "order-1",
            order: newApiOrder({ partial: true, facts: partialFacts() }),
            t: t as typeof en,
            locale,
          }),
        );
      };
      const missing = await render404({ outcome: "not_found" });
      expect(screen.getByText(t.orderDetail.shippingUnavailable)).toBeInTheDocument();
      expect(screen.queryByText(t.orderDetail.shippingNotYetFulfilled)).toBeNull();
      missing.unmount();

      await render404({ outcome: "ok", entries: [] });
      expect(screen.getByText(t.orderDetail.shippingNotYetFulfilled)).toBeInTheDocument();
      expect(screen.queryByText(t.orderDetail.shippingUnavailable)).toBeNull();
    },
  );

  it("T3-6: the summary isolates carrier, service and tracking in bdi (Arabic render, real summary)", async () => {
    mocks.load.mockResolvedValue({
      outcome: "ok",
      entries: [
        {
          fulfillment: fulfillmentDto({ id: "ful-1" }),
          shipment: {
            outcome: "ok",
            shipment: {
              ...shipmentOf("s1", "TRK-123"),
              carrier: "بوسطة Bosta",
              carrierService: "Express توصيل",
            },
          },
        },
      ],
    });
    render(
      await OrderShippingCard({
        orderId: "order-1",
        order: newApiOrder({ partial: true, facts: partialFacts() }),
        t: ar as typeof en,
        locale: "ar",
      }),
    );
    for (const text of ["بوسطة Bosta", "Express توصيل", "TRK-123"]) {
      const node = screen.getByText(text);
      expect(node.tagName).toBe("BDI");
      expect(node).toHaveAttribute("dir", "auto");
    }
  });
});
