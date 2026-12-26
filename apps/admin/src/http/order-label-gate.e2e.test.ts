import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FulfillmentController } from "@platform/fulfillment";
import { InMemoryCarrierCredentialVault, type ShippingController } from "@platform/shipping";
import { fakeRegistration } from "@platform/shipping/testing";
import { logger } from "@platform/utils";
import { HARNESS_TENANT as tenantId } from "./testing/orders-harness";
import { refundHttpHarness, type RefundHttpHarness } from "./testing/refund-http-harness";

/** Wave 3b-4a: no carrier label for work that was stopped, or for a sum the order no longer has. */

const TOTAL = 2_000;
let h: RefundHttpHarness;
let fulfillment: FulfillmentController;
let shipping: ShippingController;
let orderId: string;
let fulfillmentOrderId: string;
let shipmentId: string;
let carrier: ReturnType<typeof fakeRegistration>;

const inner = <T>(facade: unknown, name: string): T => (facade as Record<string, T>)[name] as T;

beforeEach(async () => {
  expect.hasAssertions();
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(() => undefined);
  }
  carrier = fakeRegistration();
  h = await refundHttpHarness(undefined, {
    carrierRegistrations: [carrier.registration],
    carrierCredentialVault: new InMemoryCarrierCredentialVault(),
  });
  fulfillment = inner(h.admin.fulfillment, "fulfillment");
  shipping = inner(h.admin.shipping, "shipping");
  const connected = await shipping.updateCarrierSettings({
    tenantId,
    carrierKey: "bosta",
    enabled: true,
    credentials: { apiKey: "key" },
  });
  expect(connected.status).toBe(200);
  ({ orderId } = await h.paidOrder("cod", { quantity: 2, unpaid: true }));
  const context = await h.send("GET", `/orders/${orderId}/refund-context`);
  const [line] = context.body["lines"] as readonly { readonly orderItemId: string }[];
  const made = await fulfillment.create({
    tenantId,
    orderRef: orderId,
    items: [{ productRef: "p-1", quantity: 2, orderItemRef: line?.orderItemId ?? "" }],
  });
  ({ fulfillmentOrderId } = made.body as { readonly fulfillmentOrderId: string });
  const parcel = await shipping.create({
    tenantId,
    fulfillmentRef: fulfillmentOrderId,
    packages: [{ reference: "1", itemRefs: ["p-1"], weightGrams: 1 }],
  });
  ({ shipmentId } = parcel.body as { readonly shipmentId: string });
});
afterEach(async () => {
  await h.close();
  vi.restoreAllMocks();
});

const label = (codAmountMinor: number, currency = "EGP") =>
  shipping.createLabel({
    tenantId,
    shipmentId,
    carrier: {
      carrierKey: "bosta",
      reference: "1001",
      recipient: { name: "Name", phone: "01000000000" },
      address: { line1: "1 Main", city: "Cairo", province: "EG-C", country: "EG" },
      codAmountMinor,
      currency,
      itemsCount: 2,
      description: "Toy",
      packageImages: [],
    },
  });
const refused = async (answer: ReturnType<typeof label>, code: string) => {
  expect(await answer).toMatchObject({ status: 409, body: { code } });
  expect(carrier.record.createCalls).toHaveLength(0);
};

describe("the label gate", () => {
  it("the order's own total, or nothing to collect, gets a label", async () => {
    expect((await label(TOTAL)).status).toBe(200);
    expect(carrier.record.createCalls).toHaveLength(1);
  });

  it("nothing to collect is not compared with the total", async () => {
    expect((await label(0)).status).toBe(200);
  });

  it.each([
    ["another sum", TOTAL - 1, "EGP"],
    ["another currency", TOTAL, "SAR"],
  ])("%s than the order's total is refused: the order changed", async (_name, amount, currency) => {
    await refused(label(amount, currency), "ORDER_CHANGED");
  });

  it("a fulfilment that was cancelled is refused: the order changed", async () => {
    const moved = await fulfillment.advance({
      tenantId,
      fulfillmentOrderId,
      toStatus: "cancelled",
    });
    expect(moved.status).toBe(200);
    await refused(label(TOTAL), "ORDER_CHANGED");
  });

  it("a cancelled order is still refused as not shippable", async () => {
    await h.orders.advance({ tenantId, orderId, toStatus: "cancelled" });
    await refused(label(TOTAL), "ORDER_NOT_SHIPPABLE");
  });
});
