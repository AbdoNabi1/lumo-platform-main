import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FulfillmentController } from "@platform/fulfillment";
import { CarrierFulfillmentAdapter } from "./carrier-fulfillment.adapter";
import type { ShippableOrder } from "./ports";

beforeEach(() => {
  expect.hasAssertions();
});
const order: ShippableOrder = {
  orderId: "o-1",
  orderNumber: "1001",
  open: true,
  paymentStatus: "paid",
  totalMinor: 100,
  currency: "EGP",
  items: [
    {
      productId: "p-1",
      orderItemRef: "oi-1",
      variantId: null,
      name: "Item",
      variantTitle: null,
      quantity: 1,
      imageUrl: null,
    },
  ],
  shippingAddress: { line1: "Street", city: "Cairo", country: "EG" },
};
const target = (extra: object = {}) => ({
  status: 200,
  body: { fulfillmentOrderId: "f-1", status: "created", created: false, ...extra },
});
function setup(
  prepare: unknown = {
    status: 200,
    body: { fulfillmentOrderId: "f-1", status: "packing_completed" },
  },
  ensure: unknown = target(),
) {
  const api = {
    ensureCarrierTarget: vi.fn().mockResolvedValue(ensure),
    prepareForCarrier: vi.fn().mockResolvedValue(prepare),
    attachCarrierShipment: vi
      .fn()
      .mockResolvedValue({ status: 409, body: { message: "FULFILLMENT_NOT_ATTACHABLE: no" } }),
    detachCarrierShipment: vi.fn().mockResolvedValue({ status: 200 }),
  };
  return { api, adapter: new CarrierFulfillmentAdapter(api as unknown as FulfillmentController) };
}
const refusal = (code: string) => ({
  status: 409,
  body: { code, message: `${code}: reason` },
});
describe("CarrierFulfillmentAdapter", () => {
  it.each([
    ["STOCK_NOT_RESERVED", "STOCK_NOT_RESERVED"],
    ["SHIPMENT_IN_PROGRESS", "SHIPMENT_IN_PROGRESS"],
    ["FULFILLMENT_NOT_SHIPPABLE", "ORDER_NOT_SHIPPABLE"],
    ["OTHER", "ORDER_NOT_SHIPPABLE"],
  ])("maps %s from the prepare body.message", async (prefix, code) => {
    const { adapter } = setup({
      status: 422,
      body: { code: "BUSINESS_RULE", message: `${prefix}: reason` },
    });
    expect(await adapter.ensureReady("t-1", order)).toEqual({ ok: false, code, httpStatus: 409 });
  });

  it.each([
    ["CARRIER_PARTIAL_UNSUPPORTED", "CARRIER_PARTIAL_UNSUPPORTED"],
    ["LEGACY_FULFILMENT_AMBIGUOUS", "LEGACY_FULFILMENT_AMBIGUOUS"],
    ["ORDER_NOT_OPEN", "ORDER_NOT_SHIPPABLE"],
    ["FULFILLMENT_NOT_SHIPPABLE", "ORDER_NOT_SHIPPABLE"],
    ["UNKNOWN_FUTURE_CODE", "ORDER_NOT_SHIPPABLE"],
  ])(
    "a %s refusal of the locked target selection is handed on as %s, before prepare",
    async (prefix, code) => {
      const { adapter, api } = setup(undefined, refusal(prefix));

      expect(await adapter.ensureReady("t-1", order)).toEqual({
        ok: false,
        code,
        httpStatus: 409,
      });
      expect(api.prepareForCarrier).not.toHaveBeenCalled();
    },
  );

  it("maps a missing order to ORDER_NOT_FOUND", async () => {
    const { adapter, api } = setup(undefined, { status: 404, body: { message: "missing" } });
    expect(await adapter.ensureReady("t-1", order)).toEqual({
      ok: false,
      code: "ORDER_NOT_FOUND",
      httpStatus: 404,
    });
    expect(api.prepareForCarrier).not.toHaveBeenCalled();
  });

  it("maps a missing fulfillment on prepare to ORDER_NOT_FOUND", async () => {
    const { adapter } = setup({ status: 404, body: { message: "missing" } });
    expect(await adapter.ensureReady("t-1", order)).toEqual({
      ok: false,
      code: "ORDER_NOT_FOUND",
      httpStatus: 404,
    });
  });

  it("asks Fulfillment for the whole-order target by order ref only — no item list, no newest lookup", async () => {
    const { adapter, api } = setup();

    expect(await adapter.ensureReady("t-1", order)).toEqual({
      ok: true,
      fulfillmentOrderId: "f-1",
      status: "packing_completed",
    });
    expect(api.ensureCarrierTarget).toHaveBeenCalledTimes(1);
    expect(api.ensureCarrierTarget).toHaveBeenCalledWith({ tenantId: "t-1", orderRef: "o-1" });
  });

  it("prepares EXACTLY the id the locked selection returned and hands on its label's tracking number", async () => {
    const { adapter, api } = setup(
      { status: 200, body: { fulfillmentOrderId: "f-9", status: "tracking_assigned" } },
      target({ fulfillmentOrderId: "f-9", trackingNumber: "5108002" }),
    );

    expect(await adapter.ensureReady("t-1", order)).toEqual({
      ok: true,
      fulfillmentOrderId: "f-9",
      status: "tracking_assigned",
      trackingNumber: "5108002",
    });
    expect(api.prepareForCarrier).toHaveBeenCalledWith({
      tenantId: "t-1",
      fulfillmentOrderId: "f-9",
    });
  });

  it("returns false when attach refuses", async () => {
    const { adapter } = setup();
    expect(await adapter.attach("t-1", "f-1", "bosta", "d-1", "5108002")).toBe(false);
  });

  it("detaches the exact fulfilment, with the expected tracking number when given", async () => {
    const { adapter, api } = setup();
    expect(await adapter.detach("t-1", "f-1", "5108002")).toBe(true);
    expect(api.detachCarrierShipment).toHaveBeenCalledWith({
      tenantId: "t-1",
      fulfillmentOrderId: "f-1",
      expectedTrackingNumber: "5108002",
    });
  });
});
