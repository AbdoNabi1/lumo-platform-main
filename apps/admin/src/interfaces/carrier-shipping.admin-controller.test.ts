import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Principal } from "@platform/contracts";
import { CarrierShippingAdminController } from "./carrier-shipping.admin-controller";
import type { AdminGuard } from "./admin-guard";
import type { ShippingController } from "@platform/shipping";
import type { FulfillmentController } from "@platform/fulfillment";
import type { CarrierOrderReader, ShippableOrder } from "../carrier-shipping/ports";
import type { CarrierFulfillmentAdapter } from "../carrier-shipping/carrier-fulfillment.adapter";
import type { ShipOrderWithCarrier } from "../carrier-shipping/ship-order-with-carrier";

beforeEach(() => {
  expect.hasAssertions();
});
const principal = {} as Principal;

interface FakeFulfilment {
  readonly id: string;
  readonly status: string;
  /** Quantity of the single order line `oi-1` (one item); `[]` = no items. */
  readonly items: readonly number[];
  readonly carrier?: boolean;
  readonly dispatched?: boolean;
}
/** A duck-typed `FulfillmentOrder` carrying exactly what `quantityFulfilmentOf` and the selector read. */
function fakeFulfilment(spec: FakeFulfilment) {
  return {
    id: { toString: () => spec.id },
    status: { value: spec.status },
    items: spec.items.map((quantity) => ({
      productRef: { value: "p-1" },
      quantity,
      orderItemRef: "oi-1",
      variantRef: undefined,
    })),
    dispatchedAt: spec.dispatched === true ? new Date("2026-12-01T10:00:00.000Z") : undefined,
    deliveredAt: undefined,
    trackingNumber: spec.carrier === true ? { value: "TN-1" } : undefined,
    carrierReference: spec.carrier === true ? { carrier: "bosta", reference: "d-1" } : undefined,
  };
}

const order: ShippableOrder = {
  orderId: "o-1",
  orderNumber: "1001",
  open: true,
  paymentStatus: "paid",
  totalMinor: 100,
  currency: "EGP",
  shippingAddress: { line1: "Street", city: "Cairo", country: "EG" },
  items: [
    {
      productId: "p-1",
      orderItemRef: "oi-1",
      variantId: null,
      name: "A",
      variantTitle: null,
      quantity: 5,
      imageUrl: null,
    },
  ],
};
/** A whole-order target (5 of the single line). */
const whole = (id: string, status = "tracking_assigned", extra: Partial<FakeFulfilment> = {}) =>
  fakeFulfilment({ id, status, items: [5], ...extra });

function setup(
  options: {
    readonly shipmentStatus?: string;
    readonly list?: readonly unknown[];
    readonly listResponse?: { status: number; body: unknown };
    readonly order?: Partial<ShippableOrder>;
  } = {},
) {
  const { shipmentStatus = "created" } = options;
  const orders = {
    read: vi.fn().mockResolvedValue({ ...order, ...options.order }),
  };
  const rawFulfillment = {
    listByOrder: vi
      .fn()
      .mockResolvedValue(
        options.listResponse ?? { status: 200, body: options.list ?? [whole("f-1", "created")] },
      ),
  };
  const shipmentOf = (status: string) => ({
    id: { toString: () => "s-1" },
    fulfillmentRef: "f-1",
    attempts: [],
    trackingEvents: [],
    needsCarrierReview: false,
    status: { value: status },
    label: status === "label_created" ? {} : undefined,
    carrier: status === "label_created" ? {} : undefined,
    trackingNumber: status === "label_created" ? {} : undefined,
  });
  const shipping = {
    getByFulfillment: vi.fn().mockResolvedValue({ status: 200, body: shipmentOf(shipmentStatus) }),
    printCarrierAwbs: vi
      .fn()
      .mockResolvedValue({ status: 200, body: { pdf: new Uint8Array([37, 80, 68, 70]) } }),
    getShipment: vi.fn(),
    cancelCarrierShipment: vi.fn().mockResolvedValue({
      status: 200,
      body: {
        shipmentId: "s-1",
        status: "voided",
        fulfillmentRef: "f-1",
        trackingNumber: "old-tn",
      },
    }),
    listEnabledCarriers: vi.fn().mockResolvedValue({ status: 200, body: { carriers: [] } }),
  };
  const fulfillment = { detach: vi.fn().mockResolvedValue(true) };
  const controller = new CarrierShippingAdminController({
    guard: { ensure: vi.fn().mockResolvedValue(null) } as unknown as AdminGuard,
    orders: orders as unknown as CarrierOrderReader,
    rawFulfillment: rawFulfillment as unknown as FulfillmentController,
    fulfillment: fulfillment as unknown as CarrierFulfillmentAdapter,
    shipping: shipping as unknown as ShippingController,
    shipper: {} as ShipOrderWithCarrier,
  });
  return { controller, shipping, fulfillment, rawFulfillment, orders };
}
const view = (s: ReturnType<typeof setup>) =>
  s.controller.orderCarrierShipment(principal, { tenantId: "t-1", orderId: "o-1" });
const awbs = (s: ReturnType<typeof setup>) =>
  s.controller.printAwbs(principal, { tenantId: "t-1", orderIds: ["o-1"] });

describe("printAwbs", () => {
  it("returns all unlabelled order numbers without calling shipping print", async () => {
    const s = setup();
    expect(await awbs(s)).toMatchObject({
      status: 409,
      body: { code: "AWB_NOT_AVAILABLE", orderNumbers: ["1001"] },
    });
    expect(s.shipping.printCarrierAwbs).not.toHaveBeenCalled();
  });

  it("returns a private no-store PDF", async () => {
    const s = setup({ shipmentStatus: "label_created" });
    const response = await awbs(s);
    expect(response).toMatchObject({
      status: 200,
      headers: { "content-type": "application/pdf", "cache-control": "private, no-store" },
    });
    expect(Buffer.isBuffer(response.body)).toBe(true);
  });

  it("reads EVERY fulfilment of the order (listByOrder), never the newest one", async () => {
    const s = setup({ shipmentStatus: "label_created" });
    await awbs(s);
    expect(s.rawFulfillment.listByOrder).toHaveBeenCalledWith({ tenantId: "t-1", orderRef: "o-1" });
  });

  it("prints the LABELLED fulfilment's waybill when a newer cancelled row exists (wrong-AWB case)", async () => {
    const s = setup({
      shipmentStatus: "label_created",
      list: [
        whole("f-label", "tracking_assigned", { carrier: true }),
        fakeFulfilment({ id: "f-newer", status: "cancelled", items: [2] }),
      ],
    });

    expect((await awbs(s)).status).toBe(200);

    expect(s.shipping.getByFulfillment).toHaveBeenCalledTimes(1);
    expect(s.shipping.getByFulfillment).toHaveBeenCalledWith({
      tenantId: "t-1",
      fulfillmentRef: "f-label",
    });
  });

  it("an order with no fulfilment is 'no waybill', and a failed list read is NOT", async () => {
    const empty = setup({ list: [] });
    expect(await awbs(empty)).toMatchObject({ status: 409, body: { code: "AWB_NOT_AVAILABLE" } });
    expect(empty.shipping.getByFulfillment).not.toHaveBeenCalled();

    const broken = setup({ listResponse: { status: 503, body: { code: "UNAVAILABLE" } } });
    expect(await awbs(broken)).toEqual({ status: 503, body: { code: "UNAVAILABLE" } });
    expect(broken.shipping.printCarrierAwbs).not.toHaveBeenCalled();
  });
});

describe("cancel", () => {
  it("detaches the exact fulfillment after cancellation", async () => {
    const s = setup();
    expect(
      await s.controller.cancel(principal, { tenantId: "t-1", shipmentId: "s-1" }),
    ).toMatchObject({ status: 200, body: { shipmentId: "s-1", status: "voided" } });
    expect(s.fulfillment.detach).toHaveBeenCalledWith("t-1", "f-1", "old-tn");
  });
});

describe("orderCarrierShipment (view)", () => {
  it("a single whole-order target: canShip, no refusal, that fulfilment and its shipment", async () => {
    const s = setup({ list: [whole("f-1", "created")] });
    expect(await view(s)).toMatchObject({
      status: 200,
      body: { fulfillmentOrderId: "f-1", canShip: true, shipRefusal: null },
    });
    expect(s.rawFulfillment.listByOrder).toHaveBeenCalledWith({ tenantId: "t-1", orderRef: "o-1" });
  });

  it("no fulfilment yet: a full target will be created, so canShip is true", async () => {
    const s = setup({ list: [] });
    expect(await view(s)).toMatchObject({
      status: 200,
      body: { fulfillmentOrderId: null, shipment: null, canShip: true, shipRefusal: null },
    });
    expect(s.shipping.getByFulfillment).not.toHaveBeenCalled();
  });

  it("a partial manual target looks 'created' (an eligible-looking enum) but canShip=false, CARRIER_PARTIAL_UNSUPPORTED", async () => {
    const s = setup({ list: [fakeFulfilment({ id: "f-p", status: "created", items: [2] })] });
    expect(await view(s)).toMatchObject({
      status: 200,
      body: {
        fulfillmentOrderId: "f-p",
        canShip: false,
        shipRefusal: "CARRIER_PARTIAL_UNSUPPORTED",
      },
    });
  });

  it("a dispatched partial + remainder: canShip=false and the dispatched shipment is not offered for a new label", async () => {
    const s = setup({
      list: [
        fakeFulfilment({ id: "f-1", status: "shipment_dispatched", items: [2], dispatched: true }),
        fakeFulfilment({ id: "f-2", status: "created", items: [3] }),
      ],
    });
    expect(await view(s)).toMatchObject({
      status: 200,
      body: { canShip: false, shipRefusal: "CARRIER_PARTIAL_UNSUPPORTED" },
    });
  });

  it("a newer cancelled row never hides the labelled shipment: it is still displayed", async () => {
    const s = setup({
      shipmentStatus: "label_created",
      list: [
        whole("f-label", "tracking_assigned", { carrier: true }),
        fakeFulfilment({ id: "f-newer", status: "cancelled", items: [2] }),
      ],
    });

    const response = await view(s);

    expect(response).toMatchObject({
      status: 200,
      body: { fulfillmentOrderId: "f-label", canShip: true },
    });
    expect((response.body as { shipment: { shipmentId?: string } | null }).shipment).not.toBeNull();
    expect(s.shipping.getByFulfillment).toHaveBeenCalledWith({
      tenantId: "t-1",
      fulfillmentRef: "f-label",
    });
  });

  it("display is separate from permission: a dispatched labelled shipment is shown even though canShip=false", async () => {
    const s = setup({
      shipmentStatus: "label_created",
      list: [whole("f-label", "shipment_dispatched", { carrier: true, dispatched: true })],
    });

    const response = await view(s);

    expect(response).toMatchObject({
      status: 200,
      body: { fulfillmentOrderId: "f-label", canShip: false, shipRefusal: "ALREADY_SHIPPED" },
    });
    expect((response.body as { shipment: unknown }).shipment).not.toBeNull();
  });

  it("a closed order: canShip=false, ORDER_NOT_OPEN", async () => {
    const s = setup({ list: [], order: { open: false } });
    expect(await view(s)).toMatchObject({
      status: 200,
      body: { canShip: false, shipRefusal: "ORDER_NOT_OPEN" },
    });
  });

  it("a failed list read is passed through: never canShip:true and never 'no fulfilment'", async () => {
    const s = setup({ listResponse: { status: 503, body: { code: "UNAVAILABLE" } } });
    expect(await view(s)).toEqual({ status: 503, body: { code: "UNAVAILABLE" } });
    expect(s.shipping.getByFulfillment).not.toHaveBeenCalled();
  });
});
