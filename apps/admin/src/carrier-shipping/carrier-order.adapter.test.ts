import { beforeEach, expect, it, vi } from "vitest";
import type { OrderController } from "@platform/orders";
import type { PaymentController } from "@platform/payments";
import { CarrierOrderAdapter } from "./carrier-order.adapter";

beforeEach(() => {
  expect.hasAssertions();
});
it("derives order payment history, reads lines net of refunds, and resolves their images in the order tenant", async () => {
  const getOrder = vi.fn().mockResolvedValue({
    status: 200,
    body: {
      id: { toString: () => "o-1" },
      orderNumber: { value: "1001" },
      history: [{ type: "paid" }],
      totalAmount: () => ({ amountMinor: 25000 }),
      currency: "EGP",
      paymentRef: "pi-1",
      shippingAddress: { line1: "Street", city: "Cairo", country: "EG" },
      items: [
        {
          id: { toString: () => "oi-1" },
          snapshot: { productId: "p-1", variantRef: "v-1", name: "Shirt", variantTitle: "Blue" },
          quantity: 5,
          netQuantity: 2,
        },
        {
          id: { toString: () => "oi-2" },
          snapshot: { productId: "p-2", name: "Refunded cap" },
          quantity: 1,
          netQuantity: 0,
        },
      ],
    },
  });
  const orderRefunds = vi.fn().mockResolvedValue({ status: 200, body: [] });
  const lineImageUrls = vi.fn().mockResolvedValue(new Map([["p-1:v-1", "https://example.com/a"]]));
  const adapter = new CarrierOrderAdapter({
    orders: { getOrder, orderRefunds } as Pick<OrderController, "getOrder" | "orderRefunds">,
    payments: {} as PaymentController,
    lineImageUrls,
  });
  expect(await adapter.read("t-1", "o-1")).toEqual(
    expect.objectContaining({
      orderId: "o-1",
      orderNumber: "1001",
      paymentStatus: "paid",
      open: true,
      totalMinor: 25000,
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
      ],
    }),
  );
  expect(getOrder).toHaveBeenCalledWith({ tenantId: "t-1", orderId: "o-1" });
  expect(lineImageUrls).toHaveBeenCalledWith("t-1", [{ productId: "p-1", variantId: "v-1" }]);
});
it("carries the order line id and a null variant for a variant-less line", async () => {
  const body = {
    id: { toString: () => "o-1" },
    orderNumber: { value: "1001" },
    history: [{ type: "paid" }],
    totalAmount: () => ({ amountMinor: 100 }),
    currency: "EGP",
    shippingAddress: { line1: "Street", city: "Cairo", country: "EG" },
    items: [
      {
        id: { toString: () => "oi-9" },
        snapshot: { productId: "p-9", name: "Cap" },
        quantity: 1,
        netQuantity: 1,
      },
    ],
  };
  const adapter = new CarrierOrderAdapter({
    orders: {
      getOrder: vi.fn().mockResolvedValue({ status: 200, body }),
      orderRefunds: vi.fn().mockResolvedValue({ status: 200, body: [] }),
    } as Pick<OrderController, "getOrder" | "orderRefunds">,
    payments: {} as PaymentController,
    lineImageUrls: vi.fn().mockResolvedValue(new Map()),
  });

  const read = await adapter.read("t-1", "o-1");

  expect(read?.items[0]).toMatchObject({ orderItemRef: "oi-9", variantId: null });
});
it("reads COD intent currency and amount in tenant scope", async () => {
  const getPaymentIntent = vi.fn().mockResolvedValue({
    status: 200,
    body: {
      provider: "cod",
      status: { value: "created" },
      amount: { amountMinor: 25000, currency: "EGP" },
    },
  });
  const adapter = new CarrierOrderAdapter({
    orders: {} as OrderController,
    payments: { getPaymentIntent } as Pick<PaymentController, "getPaymentIntent">,
    lineImageUrls: vi.fn(),
  });
  expect(await adapter.codIntent("t-1", "pi-1")).toEqual({
    provider: "cod",
    status: "created",
    amountMinor: 25000,
    currency: "EGP",
  });
  expect(getPaymentIntent).toHaveBeenCalledWith({ tenantId: "t-1", paymentIntentId: "pi-1" });
});

function stubOrderBody() {
  return {
    id: { toString: () => "o-1" },
    orderNumber: { value: "1001" },
    history: [{ type: "paid" }],
    totalAmount: () => ({ amountMinor: 10000 }),
    currency: "EGP",
    paymentRef: "pi-1",
    shippingAddress: { line1: "Street", city: "Cairo", country: "EG" },
    items: [],
  };
}

function adapterWith(orderRefunds: ReturnType<typeof vi.fn>) {
  return new CarrierOrderAdapter({
    orders: {
      getOrder: vi.fn().mockResolvedValue({ status: 200, body: stubOrderBody() }),
      orderRefunds,
    } as Pick<OrderController, "getOrder" | "orderRefunds">,
    payments: {} as PaymentController,
    lineImageUrls: vi.fn().mockResolvedValue(new Map()),
  });
}

it("derives partially_refunded / refunded from the recorded refunds (a fully refunded order is not paid)", async () => {
  const records = (amounts: readonly number[]) => ({
    status: 200,
    body: amounts.map((amountMinor) => ({ amountMinor })),
  });
  expect(
    (await adapterWith(vi.fn().mockResolvedValue(records([2500]))).read("t-1", "o-1"))
      ?.paymentStatus,
  ).toBe("partially_refunded");
  expect(
    (await adapterWith(vi.fn().mockResolvedValue(records([2500, 7500]))).read("t-1", "o-1"))
      ?.paymentStatus,
  ).toBe("refunded");
  expect(
    (await adapterWith(vi.fn().mockResolvedValue(records([]))).read("t-1", "o-1"))?.paymentStatus,
  ).toBe("paid");
});

it("refuses to read the order when the required refund facts are unavailable (rejected AND non-200)", async () => {
  await expect(
    adapterWith(vi.fn().mockRejectedValue(new Error("db down"))).read("t-1", "o-1"),
  ).rejects.toThrow("db down");
  await expect(
    adapterWith(vi.fn().mockResolvedValue({ status: 500, body: { message: "boom" } })).read(
      "t-1",
      "o-1",
    ),
  ).rejects.toThrow("refund facts unavailable");
});
