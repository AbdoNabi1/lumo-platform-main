import { beforeEach, describe, expect, it } from "vitest";
import { BusinessRuleError, ProductRef, UniqueEntityId } from "@platform/domain";
import { FulfillmentOrder } from "./fulfillment-order";
import { FulfillmentItem } from "./value-objects/fulfillment-item";
import { FulfillmentStatus } from "./value-objects/fulfillment-status";
import type { FulfillmentStatusValue } from "./value-objects/fulfillment-status";

beforeEach(() => {
  expect.hasAssertions();
});

const T1 = new Date("2026-12-13T10:00:00.000Z");
const T2 = new Date("2026-12-13T11:00:00.000Z");
const T3 = new Date("2026-12-13T12:00:00.000Z");

function item(): FulfillmentItem {
  const product = ProductRef.create("product-1");
  if (!product.ok) throw new Error("invalid fixture");
  const result = FulfillmentItem.create(product.value, 1);
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

function persisted(status: FulfillmentStatusValue, dispatchedAt?: Date): FulfillmentOrder {
  return FulfillmentOrder.reconstitute(
    UniqueEntityId.from("ff-1"),
    "order-1",
    [item()],
    FulfillmentStatus.from(status),
    3,
    dispatchedAt === undefined ? {} : { dispatchedAt },
  );
}

describe("FulfillmentOrder.dispatchedAt — the cutover marker", () => {
  it("is stamped by the generic transition into shipment_dispatched, atomically with status and event", () => {
    const order = persisted("tracking_assigned");

    order.transition("shipment_dispatched", "evt-1", T1);

    expect(order.status.value).toBe("shipment_dispatched");
    expect(order.dispatchedAt).toEqual(T1);
    const events = order.pullDomainEvents();
    expect(events).toHaveLength(1);
    expect(events[0]?.eventName).toBe("fulfillment.transitioned");
  });

  it("is stamped through the named dispatch wrapper too (it delegates to transition)", () => {
    const order = persisted("tracking_assigned");

    order.dispatch("evt-1", T1);

    expect(order.dispatchedAt).toEqual(T1);
  });

  it("is stamped once and never moved or cleared by later transitions", () => {
    const order = persisted("tracking_assigned");
    order.dispatch("evt-1", T1);

    order.markInTransit("evt-2", T2);
    order.markOutForDelivery("evt-3", T2);
    order.markDelivered("evt-4", T3);
    order.close("evt-5", T3);

    expect(order.dispatchedAt).toEqual(T1);
  });

  it("is not stamped by any other transition", () => {
    const order = persisted("created");

    order.requestReservation("evt-1", T1);
    order.confirmReservation("evt-2", T1);
    order.startPicking("evt-3", T1);

    expect(order.dispatchedAt).toBeUndefined();
  });

  it("is not stamped when the transition is refused", () => {
    const order = persisted("created");

    expect(() => order.transition("shipment_dispatched", "evt-1", T1)).toThrow(BusinessRuleError);

    expect(order.dispatchedAt).toBeUndefined();
    expect(order.status.value).toBe("created");
    expect(order.pullDomainEvents()).toHaveLength(0);
  });

  it("a legacy row old code left dispatched or in transit keeps a null marker forever (pre-cutover)", () => {
    const dispatched = persisted("shipment_dispatched");
    const inTransit = persisted("in_transit");

    // Reconstitution raised no event and set no marker.
    expect(dispatched.dispatchedAt).toBeUndefined();
    expect(dispatched.pullDomainEvents()).toHaveLength(0);
    inTransit.markOutForDelivery("evt-1", T1);
    inTransit.markDelivered("evt-2", T2);
    dispatched.markInTransit("evt-3", T1);
    dispatched.markOutForDelivery("evt-4", T1);
    dispatched.markDelivered("evt-5", T2);

    expect(inTransit.dispatchedAt).toBeUndefined();
    expect(dispatched.dispatchedAt).toBeUndefined();
  });

  it("a legacy row still at tracking_assigned that new code dispatches IS post-cutover", () => {
    const order = persisted("tracking_assigned");

    order.dispatch("evt-1", T2);

    expect(order.dispatchedAt).toEqual(T2);
  });

  it("keeps a persisted marker on reconstitution and does not restamp on replay", () => {
    const order = persisted("shipment_dispatched", T1);

    order.markInTransit("evt-1", T3);

    expect(order.dispatchedAt).toEqual(T1);
  });
});

describe("FulfillmentOrder manual fields (read side)", () => {
  it("carries manualCarrierName / trackingUrl through reconstitute and exposes them", () => {
    const order = FulfillmentOrder.reconstitute(
      UniqueEntityId.from("ff-1"),
      "order-1",
      [item()],
      FulfillmentStatus.from("shipment_dispatched"),
      2,
      {
        manualCarrierName: "Local Courier",
        trackingUrl: "https://track.example/1",
        dispatchedAt: T1,
      },
    );

    expect(order.manualCarrierName).toBe("Local Courier");
    expect(order.trackingUrl).toBe("https://track.example/1");
    expect(order.dispatchedAt).toEqual(T1);
    expect(order.carrierReference).toBeUndefined();
  });
});
