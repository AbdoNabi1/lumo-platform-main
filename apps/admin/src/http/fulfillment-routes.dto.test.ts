import { beforeEach, describe, expect, it } from "vitest";
import type { FulfillmentOrder } from "@platform/fulfillment";
import { toFulfillmentDetailDto } from "./fulfillment-routes";

beforeEach(() => {
  expect.hasAssertions();
});

/** The DTO only reads the aggregate's getters, so a getter-shaped stub is enough. */
function order(extra: {
  manualCarrierName?: string;
  trackingUrl?: string;
  dispatchedAt?: Date;
}): FulfillmentOrder {
  return {
    id: { toString: () => "ff-1" },
    orderRef: "order-1",
    status: { value: "shipment_dispatched" },
    items: [],
    packages: [],
    carrierReference: undefined,
    trackingNumber: undefined,
    deliveredAt: undefined,
    ...extra,
  } as unknown as FulfillmentOrder;
}

describe("toFulfillmentDetailDto — manual hand-off fields (wave 3b-1b)", () => {
  it("shows the manual carrier name as the carrier, without inventing a carrier shipment id", () => {
    const dto = toFulfillmentDetailDto(
      order({
        manualCarrierName: "Local Courier",
        trackingUrl: "https://track.example/1",
        dispatchedAt: new Date("2026-12-13T10:00:00.000Z"),
      }),
    );

    expect(dto).toMatchObject({
      carrier: "Local Courier",
      carrierShipmentId: null,
      trackingNumber: null,
      trackingUrl: "https://track.example/1",
      dispatchedAt: "2026-12-13T10:00:00.000Z",
    });
  });

  it("prefers a real carrier reference over the manual carrier name", () => {
    const stub = {
      ...order({ manualCarrierName: "Local Courier" }),
      carrierReference: { carrier: "bosta", carrierShipmentId: "del-1" },
    } as unknown as FulfillmentOrder;

    expect(toFulfillmentDetailDto(stub)).toMatchObject({
      carrier: "bosta",
      carrierShipmentId: "del-1",
    });
  });

  it("is null for the optional wire additions on a legacy fulfilment", () => {
    const dto = toFulfillmentDetailDto(order({}));

    expect(dto.carrier).toBeNull();
    expect(dto.trackingUrl).toBeNull();
    expect(dto.dispatchedAt).toBeNull();
  });
});

describe("toFulfillmentDetailDto — quantityClass (wave 3b-1b-2)", () => {
  const withStatus = (status: string, extra: Record<string, unknown> = {}): FulfillmentOrder =>
    ({ ...order({}), status: { value: status }, ...extra }) as unknown as FulfillmentOrder;

  it("is the accounting's own class, so a card never copies the status table", () => {
    expect(toFulfillmentDetailDto(withStatus("confirmed")).quantityClass).toBe("allocated");
    expect(toFulfillmentDetailDto(withStatus("failed")).quantityClass).toBe("allocated");
    expect(toFulfillmentDetailDto(withStatus("shipment_dispatched")).quantityClass).toBe("shipped");
    expect(toFulfillmentDetailDto(withStatus("delivered")).quantityClass).toBe("delivered");
    expect(toFulfillmentDetailDto(withStatus("cancelled")).quantityClass).toBe("released");
  });

  it("a closed fulfilment that was dispatched is shipped, never 'currently delivered'; without evidence it is released", () => {
    expect(
      toFulfillmentDetailDto(
        withStatus("closed", { dispatchedAt: new Date("2026-12-01T10:00:00Z") }),
      ).quantityClass,
    ).toBe("shipped");
    expect(toFulfillmentDetailDto(withStatus("closed")).quantityClass).toBe("released");
  });
});
