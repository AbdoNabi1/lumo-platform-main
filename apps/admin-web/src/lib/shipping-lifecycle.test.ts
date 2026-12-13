import { beforeEach, describe, expect, it } from "vitest";
import {
  advanceableShipmentStatusesFrom,
  canRecordShipmentWebhookFrom,
  canRetryFrom,
  canUpdateTrackingFrom,
  SHIPMENT_LIFECYCLE_TRANSITIONS,
  showsCarrierLabelNote,
} from "./shipping-lifecycle";

beforeEach(() => {
  expect.hasAssertions();
});

describe("the removed generic label helpers", () => {
  it("canCreateLabelFrom / canVoidLabelFrom are no longer exported", async () => {
    const lifecycle: Record<string, unknown> = await import("./shipping-lifecycle");
    expect(lifecycle["canCreateLabelFrom"]).toBeUndefined();
    expect(lifecycle["canVoidLabelFrom"]).toBeUndefined();
  });
});

describe("showsCarrierLabelNote", () => {
  it("is true at created and label_created, where the old Create / Void label buttons stood", () => {
    expect(showsCarrierLabelNote("created")).toBe(true);
    expect(showsCarrierLabelNote("label_created")).toBe(true);
  });
  it("is false everywhere else", () => {
    for (const status of Object.keys(SHIPMENT_LIFECYCLE_TRANSITIONS)) {
      if (status === "created" || status === "label_created") continue;
      expect(showsCarrierLabelNote(status)).toBe(false);
    }
    expect(showsCarrierLabelNote("not-a-real-status")).toBe(false);
  });
});

describe("the advance dropdown cannot fake the states the removed buttons produced", () => {
  it("never offers label_created from created, nor voided from label_created", () => {
    expect(advanceableShipmentStatusesFrom("created")).not.toContain("label_created");
    expect(advanceableShipmentStatusesFrom("label_created")).not.toContain("voided");
  });
});

describe("canUpdateTrackingFrom", () => {
  it("is true at the three in-motion statuses", () => {
    expect(canUpdateTrackingFrom("carrier_accepted")).toBe(true);
    expect(canUpdateTrackingFrom("in_transit")).toBe(true);
    expect(canUpdateTrackingFrom("out_for_delivery")).toBe(true);
  });
  it("is false elsewhere", () => {
    expect(canUpdateTrackingFrom("created")).toBe(false);
    expect(canUpdateTrackingFrom("delivered")).toBe(false);
  });
});

describe("canRetryFrom", () => {
  it("is true at exactly the brief's 3 named recoverable states", () => {
    expect(canRetryFrom("rejected")).toBe(true);
    expect(canRetryFrom("delivery_failed")).toBe(true);
    expect(canRetryFrom("exception")).toBe(true);
  });
  it("is false everywhere else", () => {
    expect(canRetryFrom("created")).toBe(false);
    expect(canRetryFrom("in_transit")).toBe(false);
    expect(canRetryFrom("closed")).toBe(false);
  });
});

describe("canRecordShipmentWebhookFrom", () => {
  it("is true for every non-terminal status", () => {
    for (const status of Object.keys(SHIPMENT_LIFECYCLE_TRANSITIONS)) {
      if (status === "closed") continue;
      expect(canRecordShipmentWebhookFrom(status)).toBe(true);
    }
  });
  it("is false at the terminal status", () => {
    expect(canRecordShipmentWebhookFrom("closed")).toBe(false);
  });
});

describe("advanceableShipmentStatusesFrom", () => {
  it("excludes label_created at created (covered by the dedicated label action)", () => {
    expect(advanceableShipmentStatusesFrom("created")).toEqual(["voided", "cancelled"]);
  });
  it("excludes voided at label_created (covered by the dedicated label-void action)", () => {
    expect(advanceableShipmentStatusesFrom("label_created")).toEqual([
      "carrier_accepted",
      "rejected",
      "cancelled",
    ]);
  });
  it("excludes created at rejected/exception (covered by retry)", () => {
    expect(advanceableShipmentStatusesFrom("rejected")).toEqual(["cancelled"]);
    expect(advanceableShipmentStatusesFrom("exception")).toEqual(["closed"]);
  });
  it("excludes in_transit at delivery_failed (covered by retry)", () => {
    expect(advanceableShipmentStatusesFrom("delivery_failed")).toEqual(["exception", "closed"]);
  });
  it("returns the full transition table entry for a status with no dedicated coverage", () => {
    expect(advanceableShipmentStatusesFrom("carrier_accepted")).toEqual([
      "in_transit",
      "cancelled",
    ]);
    expect(advanceableShipmentStatusesFrom("voided")).toEqual(["created", "closed"]);
  });
  it("returns an empty array for the terminal status", () => {
    expect(advanceableShipmentStatusesFrom("closed")).toEqual([]);
  });
  it("returns an empty array for an unrecognized status rather than throwing", () => {
    expect(advanceableShipmentStatusesFrom("not-a-real-status")).toEqual([]);
  });
});
