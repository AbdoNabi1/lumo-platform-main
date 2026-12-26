import { beforeEach, describe, expect, it, vi } from "vitest";
import { ShipOrderWithCarrier } from "./ship-order-with-carrier";
import type { ShippableOrder } from "./ports";
import type { CarrierFulfillmentAdapter } from "./carrier-fulfillment.adapter";
import type { ShippingController } from "@platform/shipping";
import type { DistributedLock } from "@platform/contracts";
import { logger } from "@platform/utils";

beforeEach(() => {
  expect.hasAssertions();
});
const order: ShippableOrder = {
  orderId: "o-1",
  orderNumber: "1001",
  open: true,
  paymentStatus: "pending",
  totalMinor: 25000,
  currency: "EGP",
  paymentRef: "pi-1",
  items: [
    {
      productId: "p-1",
      orderItemRef: "oi-1",
      variantId: "v-1",
      name: "Shirt",
      variantTitle: "Blue",
      quantity: 2,
      imageUrl: "https://example.com/a",
    },
    {
      productId: "p-2",
      orderItemRef: "oi-2",
      variantId: null,
      name: "Cap",
      variantTitle: null,
      quantity: 1,
      imageUrl: "http://example.com/b",
    },
  ],
  shippingAddress: {
    recipientName: "Name",
    phone: "123",
    line1: "Street",
    city: "Cairo",
    country: "EG",
  },
};
const input = { tenantId: "t-1", orderId: "o-1", carrierKey: "bosta", idempotencyKey: "key" };
function setup(status = "missing", count = 1) {
  const orders = {
    read: vi.fn().mockResolvedValue(order),
    codIntent: vi.fn().mockResolvedValue({
      provider: "cod",
      status: "created",
      amountMinor: 25000,
      currency: "EGP",
    }),
  };
  const fulfillment = {
    ensureReady: vi
      .fn()
      .mockResolvedValue({ ok: true, fulfillmentOrderId: "f-1", status: "packing_completed" }),
    attach: vi.fn().mockResolvedValue(true),
  };
  const shipment = { id: { toString: () => "s-1" }, status: { value: status } };
  const shipping = {
    getByFulfillment: vi
      .fn()
      .mockResolvedValue(status === "missing" ? { status: 404 } : { status: 200, body: shipment }),
    create: vi
      .fn()
      .mockResolvedValue({ status: 201, body: { shipmentId: "s-1", status: "created" } }),
    countByFulfillment: vi.fn().mockResolvedValue({ status: 200, body: { count } }),
    advance: vi
      .fn()
      .mockResolvedValue({ status: 200, body: { shipmentId: "s-1", status: "created" } }),
    createLabel: vi.fn().mockResolvedValue({
      status: 200,
      body: {
        shipmentId: "s-1",
        status: "label_created",
        carrierKey: "bosta",
        carrierDeliveryId: "d-1",
        trackingNumber: "5108002",
      },
    }),
  };
  const history = { idsOfOrder: vi.fn().mockResolvedValue(["f-1"]) };
  const release = vi.fn().mockResolvedValue(true);
  const lock = {
    acquire: vi.fn().mockResolvedValue({ key: "lock", token: "token", release, extend: vi.fn() }),
  };
  const ship = new ShipOrderWithCarrier({
    orders,
    fulfillment: fulfillment as unknown as CarrierFulfillmentAdapter,
    shipping: shipping as unknown as ShippingController,
    lock: lock as DistributedLock,
    history,
  });
  return { ship, orders, fulfillment, shipping, lock, release, history };
}
describe("ShipOrderWithCarrier", () => {
  it("ships with server COD, prepares, creates, labels, and attaches", async () => {
    const s = setup();
    expect(await s.ship.execute(input)).toEqual({
      ok: true,
      value: {
        orderId: "o-1",
        orderNumber: "1001",
        shipmentId: "s-1",
        trackingNumber: "5108002",
        carrierKey: "bosta",
      },
    });
    expect(s.lock.acquire).toHaveBeenCalledWith("carrier-ship:t-1:o-1", 60_000);
    expect(s.release).toHaveBeenCalledTimes(1);
    expect(s.shipping.createLabel).toHaveBeenCalledWith(
      expect.objectContaining({
        carrier: expect.objectContaining({
          reference: "1001",
          codAmountMinor: 25000,
          itemsCount: 3,
          description: "Shirt (Blue) ×2، Cap ×1",
          packageImages: ["https://example.com/a"],
        }),
      }),
    );
    expect(s.fulfillment.attach).toHaveBeenCalledWith("t-1", "f-1", "bosta", "d-1", "5108002");
  });
  it("a held lock answers SHIPMENT_IN_PROGRESS without reading", async () => {
    const s = setup();
    s.lock.acquire.mockResolvedValue(null);
    expect(await s.ship.execute(input)).toEqual({
      ok: false,
      code: "SHIPMENT_IN_PROGRESS",
      httpStatus: 409,
    });
    expect(s.orders.read).not.toHaveBeenCalled();
  });
  it("keeps a successful shipment result if releasing the best-effort lock fails", async () => {
    const s = setup();
    s.release.mockRejectedValue(new Error("redis down"));
    expect(await s.ship.execute(input)).toMatchObject({
      ok: true,
      value: { trackingNumber: "5108002" },
    });
  });
  it("releases the lock when createLabel throws", async () => {
    const s = setup();
    s.shipping.createLabel.mockRejectedValue(new Error("failure"));
    await expect(s.ship.execute(input)).rejects.toThrow("failure");
    expect(s.release).toHaveBeenCalledTimes(1);
  });
  it("reattaches an already labelled order", async () => {
    const s = setup("label_created");
    const result = await s.ship.execute(input);
    expect(result).toMatchObject({ ok: true, value: { trackingNumber: "5108002" } });
    expect(s.fulfillment.attach).toHaveBeenCalledWith("t-1", "f-1", "bosta", "d-1", "5108002");
  });
  it.each(["returns false", "throws"])(
    "recovers the original delivery when post-label attachment %s",
    async (failure) => {
      const s = setup();
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      try {
        if (failure === "returns false") s.fulfillment.attach.mockResolvedValueOnce(false);
        else s.fulfillment.attach.mockRejectedValueOnce(new Error("Name 123 Street"));

        const expected = {
          ok: true,
          value: {
            orderId: "o-1",
            orderNumber: "1001",
            shipmentId: "s-1",
            trackingNumber: "5108002",
            carrierKey: "bosta",
          },
        };
        expect(await s.ship.execute(input)).toEqual(expected);
        expect(s.fulfillment.attach).toHaveBeenCalledTimes(1);
        expect(s.fulfillment.attach).toHaveBeenNthCalledWith(
          1,
          "t-1",
          "f-1",
          "bosta",
          "d-1",
          "5108002",
        );
        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith("carrier fulfillment attach failed", {
          tenantId: "t-1",
          fulfillmentOrderId: "f-1",
          shipmentId: "s-1",
        });
        expect(s.release).toHaveBeenCalledTimes(1);

        s.shipping.getByFulfillment.mockResolvedValue({
          status: 200,
          body: { id: { toString: () => "s-1" }, status: { value: "label_created" } },
        });
        expect(await s.ship.execute(input)).toEqual(expected);
        expect(s.fulfillment.attach).toHaveBeenCalledTimes(2);
        expect(s.fulfillment.attach).toHaveBeenNthCalledWith(
          2,
          "t-1",
          "f-1",
          "bosta",
          "d-1",
          "5108002",
        );
        expect(s.shipping.create).toHaveBeenCalledTimes(1);
        // createLabel is the idempotent controller entry point, called again to read the existing label.
        expect(s.shipping.createLabel).toHaveBeenCalledTimes(2);
        expect(warn).toHaveBeenCalledTimes(1);
        expect(s.release).toHaveBeenCalledTimes(2);
      } finally {
        warn.mockRestore();
      }
    },
  );
  it("returns a voided shipment to created", async () => {
    const s = setup("voided");
    await s.ship.execute(input);
    expect(s.shipping.advance).toHaveBeenCalledWith({
      tenantId: "t-1",
      shipmentId: "s-1",
      toStatus: "created",
    });
  });
  it("blocks exception shipments", async () => {
    const s = setup("exception");
    expect(await s.ship.execute(input)).toEqual({
      ok: false,
      code: "SHIPMENT_NEEDS_REVIEW",
      httpStatus: 409,
      orderNumber: "1001",
    });
    expect(s.shipping.createLabel).not.toHaveBeenCalled();
  });
  it("preserves the replacement base after a definite failure", async () => {
    const s = setup("created", 2);
    s.shipping.createLabel.mockResolvedValueOnce({
      status: 422,
      body: { code: "ADDRESS_NOT_SHIPPABLE", reason: "CITY_NOT_FOUND" },
    });
    expect(await s.ship.execute(input)).toEqual({
      ok: false,
      code: "ADDRESS_NOT_SHIPPABLE",
      httpStatus: 422,
      reason: "CITY_NOT_FOUND",
      orderNumber: "1001",
    });
    expect((await s.ship.execute(input)).ok).toBe(true);
    expect(s.shipping.createLabel).toHaveBeenCalledTimes(2);
    for (const call of s.shipping.createLabel.mock.calls)
      expect(call[0].carrier.reference).toBe("1001-r1");
  });
  it("uses the replacement base after manual retry", async () => {
    const s = setup("exception", 2);
    expect(await s.ship.execute(input)).toMatchObject({ ok: false, code: "SHIPMENT_NEEDS_REVIEW" });
    s.shipping.getByFulfillment.mockResolvedValue({
      status: 200,
      body: { id: { toString: () => "s-1" }, status: { value: "created" } },
    });
    expect((await s.ship.execute(input)).ok).toBe(true);
    expect(s.shipping.createLabel).toHaveBeenCalledWith(
      expect.objectContaining({ carrier: expect.objectContaining({ reference: "1001-r1" }) }),
    );
  });
  it("creates a new shipment for a carrier-cancelled predecessor", async () => {
    const s = setup("cancelled", 2);
    expect((await s.ship.execute(input)).ok).toBe(true);
    expect(s.shipping.create).toHaveBeenCalledWith({
      tenantId: "t-1",
      fulfillmentRef: "f-1",
      packages: [{ reference: "1001", itemRefs: ["p-1", "p-2"], weightGrams: 1 }],
    });
    expect(s.shipping.countByFulfillment.mock.invocationCallOrder[0]).toBeGreaterThan(
      s.shipping.create.mock.invocationCallOrder[0]!,
    );
    expect(s.shipping.createLabel).toHaveBeenCalledWith(
      expect.objectContaining({ carrier: expect.objectContaining({ reference: "1001-r1" }) }),
    );
  });
  it.each([
    ["cancelled", 2],
    ["created", 2],
    ["voided", 2],
  ])("uses stable replacement reference for %s", async (status, count) => {
    const s = setup(status as string, count as number);
    await s.ship.execute(input);
    expect(s.shipping.createLabel).toHaveBeenCalledWith(
      expect.objectContaining({ carrier: expect.objectContaining({ reference: "1001-r1" }) }),
    );
  });

  it("a fully refunded order is ORDER_NOT_SHIPPABLE and nothing downstream is called", async () => {
    const s = setup();
    s.orders.read.mockResolvedValue({ ...order, paymentStatus: "refunded" });
    expect(await s.ship.execute(input)).toMatchObject({ ok: false, code: "ORDER_NOT_SHIPPABLE" });
    expect(s.fulfillment.ensureReady).not.toHaveBeenCalled();
    expect(s.shipping.createLabel).not.toHaveBeenCalled();
  });
  it("a partially refunded order ships with COD 0 and never reads the intent", async () => {
    const s = setup();
    s.orders.read.mockResolvedValue({ ...order, paymentStatus: "partially_refunded" });
    expect((await s.ship.execute(input)).ok).toBe(true);
    expect(s.orders.codIntent).not.toHaveBeenCalled();
    expect(s.shipping.createLabel).toHaveBeenCalledWith(
      expect.objectContaining({ carrier: expect.objectContaining({ codAmountMinor: 0 }) }),
    );
  });
  it("answers a generic 503 and calls nothing when the order or its refund facts cannot be read", async () => {
    const s = setup();
    s.orders.read.mockRejectedValue(new Error("refund facts unavailable (status 500)"));
    expect(await s.ship.execute(input)).toEqual({
      ok: false,
      code: "ORDER_FACTS_UNAVAILABLE",
      httpStatus: 503,
    });
    expect(s.fulfillment.ensureReady).not.toHaveBeenCalled();
    expect(s.shipping.create).not.toHaveBeenCalled();
    expect(s.shipping.createLabel).not.toHaveBeenCalled();
    expect(s.release).toHaveBeenCalledTimes(1);
  });
  it.each(["CARRIER_PARTIAL_UNSUPPORTED", "LEGACY_FULFILMENT_AMBIGUOUS"])(
    "a %s refusal of the target selection is returned verbatim with ZERO shipment, label, attach or detach side effects",
    async (code) => {
      const s = setup();
      s.fulfillment.ensureReady.mockResolvedValue({ ok: false, code, httpStatus: 409 });
      const detach = vi.fn();
      Object.assign(s.fulfillment, { detach });

      expect(await s.ship.execute(input)).toEqual({
        ok: false,
        code,
        httpStatus: 409,
        orderNumber: "1001",
      });

      expect(s.shipping.getByFulfillment).not.toHaveBeenCalled();
      expect(s.shipping.create).not.toHaveBeenCalled();
      expect(s.shipping.advance).not.toHaveBeenCalled();
      expect(s.shipping.createLabel).not.toHaveBeenCalled();
      expect(s.fulfillment.attach).not.toHaveBeenCalled();
      expect(detach).not.toHaveBeenCalled();
      expect(s.release).toHaveBeenCalledTimes(1);
    },
  );
  it("uses EXACTLY the fulfilment id the locked selection returned for every later step", async () => {
    const s = setup();
    s.fulfillment.ensureReady.mockResolvedValue({
      ok: true,
      fulfillmentOrderId: "f-exact",
      status: "packing_completed",
    });

    expect((await s.ship.execute(input)).ok).toBe(true);

    expect(s.shipping.getByFulfillment).toHaveBeenCalledWith({
      tenantId: "t-1",
      fulfillmentRef: "f-exact",
    });
    expect(s.shipping.create).toHaveBeenCalledWith(
      expect.objectContaining({ fulfillmentRef: "f-exact" }),
    );
    expect(s.fulfillment.attach).toHaveBeenCalledWith("t-1", "f-exact", "bosta", "d-1", "5108002");
  });
});

describe("ShipOrderWithCarrier and an order edited after it was read", () => {
  const edited: ShippableOrder = {
    ...order,
    totalMinor: 40000,
    items: [{ ...order.items[0]!, quantity: 3 }],
    shippingAddress: { ...order.shippingAddress, line1: "New street" },
  };
  const editedWhile = (s: ReturnType<typeof setup>, after: ShippableOrder, amountMinor: number) =>
    s.fulfillment.ensureReady.mockImplementation(() => {
      s.orders.read.mockResolvedValue(after);
      s.orders.codIntent.mockResolvedValue({
        provider: "cod",
        status: "created",
        amountMinor,
        currency: "EGP",
      });
      return Promise.resolve({ ok: true, fulfillmentOrderId: "f-1", status: "packing_completed" });
    });

  it("asks the carrier for the sum, the items and the count of the order read after the fulfilment", async () => {
    const s = setup();
    editedWhile(s, edited, 40000);
    expect((await s.ship.execute(input)).ok).toBe(true);
    expect(s.shipping.createLabel.mock.calls[0]![0].carrier).toMatchObject({
      codAmountMinor: 40000,
      itemsCount: 3,
      description: "Shirt (Blue) ×3",
      address: { line1: "New street" },
    });
    expect(s.shipping.create).toHaveBeenCalledWith(
      expect.objectContaining({
        packages: [expect.objectContaining({ itemRefs: ["p-1"] })],
      }),
    );
  });

  it.each([
    ["was cancelled", { open: false }, "ORDER_NOT_SHIPPABLE", 409],
    ["has a sum its payment does not", { totalMinor: 41000 }, "COD_AMOUNT_MISMATCH", 409],
  ])("an order that %s meanwhile gets no label", async (_name, change, code, httpStatus) => {
    const s = setup();
    editedWhile(s, { ...edited, ...change }, 40000);
    expect(await s.ship.execute(input)).toMatchObject({ ok: false, code, httpStatus });
    expect(s.shipping.create).not.toHaveBeenCalled();
    expect(s.shipping.createLabel).not.toHaveBeenCalled();
  });

  it.each([
    ["cannot be read", () => Promise.reject(new Error("down")), "ORDER_FACTS_UNAVAILABLE", 503],
    ["is gone", () => Promise.resolve(null), "ORDER_NOT_FOUND", 404],
  ])("a second read that %s makes no label", async (_name, second, code, httpStatus) => {
    const s = setup();
    s.fulfillment.ensureReady.mockImplementation(() => {
      s.orders.read.mockImplementation(second);
      return Promise.resolve({ ok: true, fulfillmentOrderId: "f-1", status: "packing_completed" });
    });
    expect(await s.ship.execute(input)).toMatchObject({ ok: false, code, httpStatus });
    expect(s.shipping.createLabel).not.toHaveBeenCalled();
  });
});

describe("ShipOrderWithCarrier and the label reference", () => {
  const counts = (byRef: Record<string, number>) => (input: { fulfillmentRef: string }) =>
    Promise.resolve({ status: 200, body: { count: byRef[input.fulfillmentRef] ?? 0 } });

  it("counts the parcels of every fulfilment the order had", async () => {
    const s = setup();
    s.history.idsOfOrder.mockResolvedValue(["f-old", "f-older", "f-1"]);
    s.shipping.countByFulfillment.mockImplementation(counts({ "f-old": 2, "f-1": 1 }));
    expect((await s.ship.execute(input)).ok).toBe(true);
    expect(s.history.idsOfOrder).toHaveBeenCalledWith("t-1", "o-1");
    expect(s.shipping.createLabel.mock.calls[0]![0].carrier.reference).toBe("1001-r2");
  });

  it("an order whose fulfilments cannot be read gets no label", async () => {
    const s = setup();
    s.history.idsOfOrder.mockRejectedValue(new Error("down"));
    expect(await s.ship.execute(input)).toMatchObject({
      ok: false,
      code: "ORDER_FACTS_UNAVAILABLE",
      httpStatus: 503,
    });
    expect(s.shipping.createLabel).not.toHaveBeenCalled();
  });

  it("a parcel count that cannot be read is not none", async () => {
    const s = setup();
    s.history.idsOfOrder.mockResolvedValue(["f-old", "f-1"]);
    s.shipping.countByFulfillment.mockImplementation((asked: { fulfillmentRef: string }) =>
      Promise.resolve(
        asked.fulfillmentRef === "f-old"
          ? { status: 503, body: { code: "DOWN" } }
          : { status: 200, body: { count: 1 } },
      ),
    );
    expect(await s.ship.execute(input)).toMatchObject({ ok: false, code: "DOWN", httpStatus: 503 });
    expect(s.shipping.createLabel).not.toHaveBeenCalled();
  });
});
