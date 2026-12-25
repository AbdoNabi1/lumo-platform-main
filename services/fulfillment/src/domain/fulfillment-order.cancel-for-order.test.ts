import { describe, expect, it } from "vitest";
import {
  canTransitionFulfillment,
  ORDER_CANCEL_START_STATUSES,
  type FulfillmentStatusValue,
} from "./value-objects/fulfillment-status";
import { fulfilmentAt } from "../testing/fulfilment-at-fixture";

const AT = new Date("2026-12-26T10:00:00.000Z");
const MAY: readonly FulfillmentStatusValue[] = [
  "created",
  "reservation_requested",
  "confirmed",
  "failed",
  "picking_started",
  "picking_completed",
  "packing_started",
  "packing_completed",
];
const MAY_NOT: readonly FulfillmentStatusValue[] = [
  "shipment_created",
  "tracking_assigned",
  "shipment_dispatched",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "delivery_failed",
  "returned",
  "cancelled",
  "closed",
];

describe("FulfillmentOrder.cancelForOrder", () => {
  it.each(MAY)("cancels work that is %s", (status) => {
    const fulfilment = fulfilmentAt(status);
    fulfilment.cancelForOrder("evt-cancel", AT);
    expect(fulfilment.status.value).toBe("cancelled");
    const events = fulfilment.pullDomainEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ data: { fromStatus: status, toStatus: "cancelled" } });
  });

  it.each(MAY_NOT)("refuses one that is %s: a carrier or the customer has it", (status) => {
    const fulfilment = fulfilmentAt(status);
    expect(() => {
      fulfilment.cancelForOrder("evt-cancel", AT);
    }).toThrow(`Cannot cancel a fulfillment from "${status}"`);
    expect(fulfilment.status.value).toBe(status);
  });

  it("lists those statuses once, and opens no new edge in the lifecycle table", () => {
    expect([...ORDER_CANCEL_START_STATUSES].sort()).toEqual([...MAY].sort());
    expect(canTransitionFulfillment("packing_completed", "cancelled")).toBe(false);
    expect(canTransitionFulfillment("picking_started", "cancelled")).toBe(false);
  });
});
