import { beforeEach, describe, expect, it } from "vitest";
import {
  advanceableFulfillmentStatusesFrom,
  canMarkShippedFrom,
  canRecordFulfillmentWebhookFrom,
  canReserveFrom,
  FULFILLMENT_LIFECYCLE_TRANSITIONS,
} from "./fulfillment-lifecycle";

beforeEach(() => {
  expect.hasAssertions();
});

describe("canReserveFrom", () => {
  it("is true at created and failed (both transition toward reservation_requested)", () => {
    expect(canReserveFrom("created")).toBe(true);
    expect(canReserveFrom("failed")).toBe(true);
  });

  it("is false everywhere else", () => {
    expect(canReserveFrom("reservation_requested")).toBe(false);
    expect(canReserveFrom("confirmed")).toBe(false);
    expect(canReserveFrom("closed")).toBe(false);
  });
});

describe("canMarkShippedFrom (the seven start statuses of the manual hand-off, D1)", () => {
  it.each([
    "created",
    "reservation_requested",
    "confirmed",
    "picking_started",
    "picking_completed",
    "packing_started",
    "packing_completed",
  ])("is true at %s", (status) => {
    expect(canMarkShippedFrom(status)).toBe(true);
  });

  it.each([
    "failed",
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
    "not-a-real-status",
    "",
  ])("is false at %j (a carrier owns it, it already shipped, or it ended)", (status) => {
    expect(canMarkShippedFrom(status)).toBe(false);
  });
});

describe('the removed "Request shipment" helper', () => {
  it("is no longer exported", async () => {
    const lifecycle: Record<string, unknown> = await import("./fulfillment-lifecycle");
    expect(lifecycle["canShipFrom"]).toBeUndefined();
  });
});

describe("canRecordFulfillmentWebhookFrom", () => {
  it("is true for every non-terminal status", () => {
    for (const status of Object.keys(FULFILLMENT_LIFECYCLE_TRANSITIONS)) {
      if (status === "closed") continue;
      expect(canRecordFulfillmentWebhookFrom(status)).toBe(true);
    }
  });

  it("is false at the terminal status", () => {
    expect(canRecordFulfillmentWebhookFrom("closed")).toBe(false);
  });
});

describe("advanceableFulfillmentStatusesFrom", () => {
  it("excludes reservation_requested at created/failed (covered by the dedicated reserve action)", () => {
    expect(advanceableFulfillmentStatusesFrom("created")).toEqual(["cancelled"]);
    expect(advanceableFulfillmentStatusesFrom("failed")).toEqual(["cancelled"]);
  });

  it("is empty at packing_completed: neither a label-less shipment_created nor a dispatch is offered manually", () => {
    expect(advanceableFulfillmentStatusesFrom("packing_completed")).toEqual([]);
  });

  it("never offers a carrier-managed state or the dispatch edge from packing_completed, shipment_created or tracking_assigned", () => {
    for (const status of ["packing_completed", "shipment_created", "tracking_assigned"] as const) {
      const offered = advanceableFulfillmentStatusesFrom(status);
      expect(offered).not.toContain("shipment_created");
      expect(offered).not.toContain("tracking_assigned");
      expect(offered).not.toContain("shipment_dispatched");
    }
  });

  it("returns the full transition table entry for a status with no dedicated action", () => {
    expect(advanceableFulfillmentStatusesFrom("confirmed")).toEqual([
      "picking_started",
      "cancelled",
    ]);
    expect(advanceableFulfillmentStatusesFrom("shipment_dispatched")).toEqual(["in_transit"]);
  });

  it("returns an empty array for the terminal status", () => {
    expect(advanceableFulfillmentStatusesFrom("closed")).toEqual([]);
  });

  it("returns an empty array for an unrecognized status rather than throwing", () => {
    expect(advanceableFulfillmentStatusesFrom("not-a-real-status")).toEqual([]);
  });

  it("every status in the hand-kept table has an entry (no key silently missing)", () => {
    for (const status of Object.keys(FULFILLMENT_LIFECYCLE_TRANSITIONS)) {
      expect(() => advanceableFulfillmentStatusesFrom(status)).not.toThrow();
    }
  });
});
