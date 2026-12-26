import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import type { Principal } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireFulfillment, type FulfillmentOrder } from "@platform/fulfillment";
import { InMemoryCarrierCredentialVault, wireShipping } from "@platform/shipping";
import { fakeRegistration } from "@platform/shipping/testing";
import { CarrierFulfillmentAdapter } from "./carrier-fulfillment.adapter";
import type { CarrierOrderReader, ShippableOrder } from "./ports";
import { ShipOrderWithCarrier } from "./ship-order-with-carrier";
import { CarrierShippingAdminController } from "../interfaces/carrier-shipping.admin-controller";
import type { AdminGuard } from "../interfaces/admin-guard";

/**
 * Wave 3b-1b-2 / T2-B — the Bosta whole-order rule through the REAL in-memory Fulfillment + Shipping graph and the
 * REAL `CarrierFulfillmentAdapter` / `ShipOrderWithCarrier` / admin controller (only the carrier provider is the
 * shipping package's recording fake). Every refusal asserts ZERO provider, shipment and label side effects.
 */
beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "t-1";
const ORDER_ID = "o-1";
const LINES = [
  { orderItemRef: "oi-1", productRef: "p-1", variantRef: null, quantity: 5 },
  { orderItemRef: "oi-2", productRef: "p-2", variantRef: "v-2", quantity: 3 },
] as const;

function shippable(open: boolean): ShippableOrder {
  return {
    orderId: ORDER_ID,
    orderNumber: "1001",
    open,
    paymentStatus: "paid",
    totalMinor: 10000,
    currency: "EGP",
    shippingAddress: {
      recipientName: "Name",
      phone: "01000000000",
      line1: "1 Main Street",
      city: "Cairo",
      province: "EG-C",
      country: "EG",
    },
    items: LINES.map((line) => ({
      productId: line.productRef,
      orderItemRef: line.orderItemRef,
      variantId: line.variantRef,
      name: line.productRef,
      quantity: line.quantity,
      imageUrl: null,
      variantTitle: null,
    })),
  };
}

async function harness() {
  let tick = 0;
  const deps = {
    serializer: new InMemoryEventSerializer(),
    idGenerator: { generate: randomUUID },
    clock: { now: () => new Date(1794520800000 + tick++) },
  };
  const fake = fakeRegistration();
  const { shipping } = wireShipping({
    ...deps,
    randomSecret: () => "review-secret",
    carrierRegistrations: [fake.registration],
    carrierCredentialVault: new InMemoryCarrierCredentialVault(),
  });
  const { fulfillment } = wireFulfillment({
    ...deps,
    partialFulfillmentEnabled: true,
    orderLines: {
      linesOfInTx: (orderRef) =>
        Promise.resolve(orderRef === ORDER_ID ? LINES.map((line) => ({ ...line })) : null),
    },
  });
  const adapter = new CarrierFulfillmentAdapter(fulfillment);
  const orders: CarrierOrderReader = {
    read: () => Promise.resolve(shippable(true)),
    codIntent: () => Promise.resolve(null),
  };
  const shipper = new ShipOrderWithCarrier({
    orders,
    fulfillment: adapter,
    shipping,
    history: {
      idsOfOrder: async (tenantId, orderRef) =>
        (
          (await fulfillment.listByOrder({ tenantId, orderRef }))
            .body as readonly FulfillmentOrder[]
        ).map((one) => one.id.toString()),
    },
  });
  const controller = new CarrierShippingAdminController({
    guard: { ensure: () => Promise.resolve(undefined) } as unknown as AdminGuard,
    orders,
    rawFulfillment: fulfillment,
    fulfillment: adapter,
    shipping,
    shipper,
  });
  expect(
    (
      await shipping.updateCarrierSettings({
        tenantId: TENANT,
        carrierKey: "bosta",
        enabled: true,
        credentials: { apiKey: "key" },
      })
    ).status,
  ).toBe(200);
  const principal = { id: "admin", kind: "staff", roles: ["admin"], tenantId: TENANT } as Principal;
  const input = { tenantId: TENANT, orderId: ORDER_ID, carrierKey: "bosta", idempotencyKey: "key" };

  const list = async (): Promise<readonly FulfillmentOrder[]> =>
    (await fulfillment.listByOrder({ tenantId: TENANT, orderRef: ORDER_ID }))
      .body as readonly FulfillmentOrder[];
  const manual = async (a: number, b = 0) => {
    const items = [
      ...(a > 0 ? [{ productRef: "p-1", quantity: a, orderItemRef: "oi-1" }] : []),
      ...(b > 0 ? [{ productRef: "p-2", quantity: b, orderItemRef: "oi-2" }] : []),
    ];
    const response = await fulfillment.create({ tenantId: TENANT, orderRef: ORDER_ID, items });
    if (response.status !== 201) throw new Error(`manual create failed ${response.status}`);
    return (response.body as { fulfillmentOrderId: string }).fulfillmentOrderId;
  };
  const noProviderSideEffects = () => {
    expect(fake.record.prepareCalls).toHaveLength(0);
    expect(fake.record.createCalls).toHaveLength(0);
  };
  return {
    shipping,
    fulfillment,
    adapter,
    shipper,
    controller,
    fake,
    input,
    principal,
    list,
    manual,
    noProviderSideEffects,
  };
}
type Harness = Awaited<ReturnType<typeof harness>>;

async function expectRefused(h: Harness, rowsBefore: readonly string[]) {
  const outcome = await h.shipper.execute(h.input);
  expect(outcome).toMatchObject({
    ok: false,
    code: "CARRIER_PARTIAL_UNSUPPORTED",
    httpStatus: 409,
    orderNumber: "1001",
  });
  h.noProviderSideEffects();
  const rows = await h.list();
  expect(rows.map((row) => row.id.toString())).toEqual(rowsBefore);
  for (const row of rows) {
    // No shipment row was created for ANY fulfilment, and none was moved forward by `prepare`.
    expect(
      (await h.shipping.getByFulfillment({ tenantId: TENANT, fulfillmentRef: row.id.toString() }))
        .status,
    ).toBe(404);
  }
  return rows;
}

describe("Bosta ships a whole order only (real graph)", () => {
  it("a single partial (2-of-5) target is refused CARRIER_PARTIAL_UNSUPPORTED; the partial is NOT converted", async () => {
    const h = await harness();
    const partial = await h.manual(2);

    const rows = await expectRefused(h, [partial]);

    expect(rows[0]?.items.map((item) => item.quantity)).toEqual([2]);
    expect(rows[0]?.status.value).toBe("created");
  });

  it("a dispatched partial + the remainder target is refused (single, bulk, view) without any side effect", async () => {
    const h = await harness();
    const dispatched = await h.manual(2);
    expect(
      (await h.fulfillment.markShipped({ tenantId: TENANT, fulfillmentOrderId: dispatched }))
        .status,
    ).toBe(200);
    const remainder = await h.manual(3, 3);

    const rows = await expectRefused(h, [dispatched, remainder]);

    expect(rows.map((row) => row.status.value)).toEqual(["shipment_dispatched", "created"]);
    // Single route: 409 + the exact code in the body.
    expect(await h.controller.ship(h.principal, h.input)).toMatchObject({
      status: 409,
      body: { code: "CARRIER_PARTIAL_UNSUPPORTED", message: "CARRIER_PARTIAL_UNSUPPORTED" },
    });
    // Bulk route: the exact code per order.
    const bulk = await h.controller.shipMany(h.principal, {
      tenantId: TENANT,
      orderIds: [ORDER_ID],
      carrierKey: "bosta",
      idempotencyKey: "bulk",
    });
    expect(bulk).toMatchObject({
      status: 200,
      body: { shipped: [], failed: [{ orderId: ORDER_ID, code: "CARRIER_PARTIAL_UNSUPPORTED" }] },
    });
    h.noProviderSideEffects();
    // The carrier view agrees: cannot start, with the same reason.
    expect(
      await h.controller.orderCarrierShipment(h.principal, { tenantId: TENANT, orderId: ORDER_ID }),
    ).toMatchObject({
      status: 200,
      body: { canShip: false, shipRefusal: "CARRIER_PARTIAL_UNSUPPORTED" },
    });
  });

  it("two pre-dispatch partials are refused", async () => {
    const h = await harness();
    const first = await h.manual(2);
    const second = await h.manual(3, 3);

    await expectRefused(h, [first, second]);
  });

  it("cancelled history + ONE full target ships, on that exact fulfilment", async () => {
    const h = await harness();
    const cancelled = await h.manual(2);
    expect(
      (
        await h.fulfillment.advance({
          tenantId: TENANT,
          fulfillmentOrderId: cancelled,
          toStatus: "cancelled",
        })
      ).status,
    ).toBe(200);

    const outcome = await h.shipper.execute(h.input);

    expect(outcome.ok).toBe(true);
    const rows = await h.list();
    expect(rows).toHaveLength(2);
    const [history, target] = rows;
    expect(history?.id.toString()).toBe(cancelled);
    expect(history?.status.value).toBe("cancelled");
    expect(target?.items.map((item) => item.quantity)).toEqual([5, 3]);
    expect(target?.trackingNumber?.value).toBeDefined();
    expect(
      (await h.shipping.getByFulfillment({ tenantId: TENANT, fulfillmentRef: cancelled })).status,
    ).toBe(404);
    expect(
      (
        await h.shipping.getByFulfillment({
          tenantId: TENANT,
          fulfillmentRef: target?.id.toString() ?? "",
        })
      ).status,
    ).toBe(200);
    expect(h.fake.record.createCalls).toHaveLength(1);
  });

  it("void + relabel reuse the SAME full target (no second fulfilment) and the view stays shippable", async () => {
    const h = await harness();
    const first = await h.shipper.execute(h.input);
    if (!first.ok) throw new Error(first.code);
    const [target] = await h.list();
    const targetId = target?.id.toString() ?? "";

    expect(
      (
        await h.controller.cancel(h.principal, {
          tenantId: TENANT,
          shipmentId: first.value.shipmentId,
        })
      ).status,
    ).toBe(200);
    expect(
      await h.controller.orderCarrierShipment(h.principal, { tenantId: TENANT, orderId: ORDER_ID }),
    ).toMatchObject({
      status: 200,
      body: { fulfillmentOrderId: targetId, canShip: true, shipRefusal: null },
    });
    const again = await h.shipper.execute(h.input);

    expect(again.ok).toBe(true);
    const rows = await h.list();
    expect(rows.map((row) => row.id.toString())).toEqual([targetId]);
    expect(h.fake.record.createCalls).toHaveLength(2);
  });

  it("a manual partial create after the full target exists loses OVER_FULFILLMENT, and Bosta never created a second row", async () => {
    const h = await harness();
    expect((await h.shipper.execute(h.input)).ok).toBe(true);

    const manual = await h.fulfillment.create({
      tenantId: TENANT,
      orderRef: ORDER_ID,
      items: [{ productRef: "p-1", quantity: 1, orderItemRef: "oi-1" }],
    });

    expect(manual.status).toBe(409);
    expect(manual.body).toMatchObject({ code: "OVER_FULFILLMENT" });
    expect(await h.list()).toHaveLength(1);
  });

  it("the shipped result of a successful whole-order label hands the SAME fulfilment id to the carrier view", async () => {
    const h = await harness();
    expect((await h.shipper.execute(h.input)).ok).toBe(true);
    const [target] = await h.list();

    const view = await h.controller.orderCarrierShipment(h.principal, {
      tenantId: TENANT,
      orderId: ORDER_ID,
    });

    expect(view).toMatchObject({
      status: 200,
      body: { fulfillmentOrderId: target?.id.toString(), canShip: true, shipRefusal: null },
    });
    expect((view.body as { shipment: unknown }).shipment).not.toBeNull();
  });
});
