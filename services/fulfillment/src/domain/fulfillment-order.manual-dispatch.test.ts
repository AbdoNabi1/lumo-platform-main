import { beforeEach, describe, expect, it } from "vitest";
import { BusinessRuleError, ProductRef, UniqueEntityId } from "@platform/domain";
import { FulfillmentOrder } from "./fulfillment-order";
import { FulfillmentItem } from "./value-objects/fulfillment-item";
import { FulfillmentStatus, type FulfillmentStatusValue } from "./value-objects/fulfillment-status";
import { validateManualDispatch } from "./value-objects/manual-dispatch";

beforeEach(() => {
  expect.hasAssertions();
});

const NOW = new Date("2026-12-13T10:00:00.000Z");

function orderAt(status: FulfillmentStatusValue): FulfillmentOrder {
  const product = ProductRef.create("product-1");
  if (!product.ok) throw new Error("fixture");
  const item = FulfillmentItem.create(product.value, 1);
  if (!item.ok) throw new Error("fixture");
  return FulfillmentOrder.reconstitute(
    UniqueEntityId.from("ff-1"),
    "order-1",
    [item.value],
    FulfillmentStatus.from(status),
    2,
  );
}

function meta(input: Parameters<typeof validateManualDispatch>[0] = {}) {
  const result = validateManualDispatch(input);
  if (!result.ok) throw new Error("fixture");
  return result.value;
}

const WALK: readonly FulfillmentStatusValue[] = [
  "created",
  "reservation_requested",
  "confirmed",
  "picking_started",
  "picking_completed",
  "packing_started",
  "packing_completed",
  "shipment_dispatched",
];

describe("FulfillmentOrder.dispatchManually", () => {
  it.each(WALK.slice(0, -1).map((status, index) => [status, WALK.length - 1 - index] as const))(
    "from %s walks %i validated step(s) to shipment_dispatched, one event each",
    (start, steps) => {
      const order = orderAt(start);
      let n = 0;

      order.dispatchManually(meta(), () => `evt-${(n += 1)}`, NOW);

      expect(order.status.value).toBe("shipment_dispatched");
      const events = order.pullDomainEvents();
      expect(events).toHaveLength(steps);
      expect(new Set(events.map((event) => event.eventId)).size).toBe(steps);
      expect(order.dispatchedAt).toEqual(NOW);
    },
  );

  it("records NO reservation attempt (Inventory was never asked)", () => {
    const order = orderAt("created");

    order.dispatchManually(meta(), () => crypto.randomUUID(), NOW);

    expect(order.attempts).toHaveLength(0);
  });

  it("sets only the metadata that was given, never a carrier reference or a shipment id", () => {
    const order = orderAt("packing_completed");

    order.dispatchManually(
      meta({
        carrierName: "Local Courier",
        trackingNumber: "TRK-1",
        trackingUrl: "https://t.example/1",
      }),
      () => crypto.randomUUID(),
      NOW,
    );

    expect(order.manualCarrierName).toBe("Local Courier");
    expect(order.trackingNumber?.value).toBe("TRK-1");
    expect(order.trackingUrl).toBe("https://t.example/1");
    expect(order.carrierReference).toBeUndefined();
  });

  it("an all-empty hand-off leaves every optional field unset", () => {
    const order = orderAt("packing_completed");

    order.dispatchManually(meta(), () => crypto.randomUUID(), NOW);

    expect(order.manualCarrierName).toBeUndefined();
    expect(order.trackingNumber).toBeUndefined();
    expect(order.trackingUrl).toBeUndefined();
  });

  it.each([
    "failed",
    "shipment_created",
    "tracking_assigned",
    "shipment_dispatched",
    "in_transit",
    "delivered",
    "cancelled",
    "closed",
  ] as const)("refuses to start from %s and changes nothing", (status) => {
    const order = orderAt(status);

    expect(() => order.dispatchManually(meta(), () => "evt", NOW)).toThrow(BusinessRuleError);

    expect(order.status.value).toBe(status);
    expect(order.dispatchedAt).toBeUndefined();
    expect(order.pullDomainEvents()).toHaveLength(0);
  });
});
