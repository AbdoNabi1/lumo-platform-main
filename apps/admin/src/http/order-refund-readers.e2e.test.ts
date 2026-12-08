import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrderController } from "@platform/orders";
import type { WiredAdmin } from "../composition";
import { adminRoutes } from "./admin-routes";
import { orderOperationsRoutes } from "./order-operations-routes";
import {
  adminStaff,
  buildOrdersAdmin,
  callRoute,
  HARNESS_TENANT,
  placeTestOrder,
  recordTestRefund,
} from "./testing/orders-harness";

beforeEach(() => {
  expect.hasAssertions();
});
afterEach(() => {
  vi.restoreAllMocks();
});

interface ListBody {
  readonly items: readonly { readonly id: string; readonly paymentStatus: string }[];
  readonly supportsPaymentStatusFilter?: boolean;
}
interface DetailBody {
  readonly paymentStatus: string;
  readonly refundedMinor: number;
  readonly refundableBalanceMinor: number;
  readonly canRefund: boolean;
  readonly refundable: boolean;
  readonly refunds: readonly {
    readonly id: string;
    readonly amountMinor: number;
    readonly currency: string;
    readonly source: string;
    readonly refundedAt: string;
  }[];
}

async function paidOrder(admin: WiredAdmin): Promise<string> {
  const orderId = await placeTestOrder(admin);
  const paid = await admin.orders.markOrderPaid(adminStaff, {
    tenantId: HARNESS_TENANT,
    orderId,
    paymentRef: "pay-1",
  });
  expect(paid.status).toBe(200);
  return orderId;
}

const detail = (admin: WiredAdmin, orderId: string) =>
  callRoute(adminRoutes(admin), "GET", "/orders/:orderId", { params: { orderId } });
const list = (admin: WiredAdmin, query: Record<string, string> = {}) =>
  callRoute(adminRoutes(admin), "GET", "/orders", { query });
const idsOf = (response: { readonly body: unknown }) =>
  (response.body as ListBody).items.map((item) => item.id).sort();

describe("order detail DTO with the money record", () => {
  it("lists the recorded refunds, derives the shared status and keeps refundable equal to canRefund", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await paidOrder(admin);
    await recordTestRefund(admin, orderId, 250, { source: "returns" });

    const response = await detail(admin, orderId);

    expect(response.status).toBe(200);
    const body = response.body as DetailBody;
    expect(body).toMatchObject({
      paymentStatus: "partially_refunded",
      refundedMinor: 250,
      refunds: [
        {
          id: expect.any(String),
          amountMinor: 250,
          currency: "EGP",
          source: "returns",
          refundedAt: "2026-07-06T10:00:00.000Z",
        },
      ],
    });
    expect(body.refundable).toBe(body.canRefund);
  });

  it("is fully refunded once the records cover the total, with nothing left to refund", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await paidOrder(admin);
    await recordTestRefund(admin, orderId, 400);
    await recordTestRefund(admin, orderId, 600);

    const body = (await detail(admin, orderId)).body as DetailBody;

    expect(body).toMatchObject({
      paymentStatus: "refunded",
      refundedMinor: 1000,
      refundableBalanceMinor: 0,
      canRefund: false,
      refundable: false,
    });
    expect(body.refunds.map((refund) => refund.amountMinor)).toEqual([400, 600]);
  });

  it("an unreadable linked payment leaves the page readable with balance 0 and canRefund false", async () => {
    const admin = buildOrdersAdmin();
    // A checkout order linked to its payment (as checkout does), then paid: an intent-backed order.
    const address = { line1: "1 Main St", city: "Cairo", postalCode: "11511", country: "EG" };
    const created = await admin.orders.createFromCheckout(adminStaff, {
      tenantId: HARNESS_TENANT,
      checkoutRef: "checkout-1",
      customerRef: "customer-1",
      currency: "EGP",
      items: [{ productId: "p-1", name: "Toy", unitPriceAmountMinor: 1000, quantity: 1 }],
      billingAddress: address,
      shippingAddress: address,
      totals: {
        subtotalMinor: 1000,
        taxMinor: 0,
        shippingMinor: 0,
        discountMinor: 0,
        totalMinor: 1000,
      },
    });
    expect(created.status).toBe(201);
    const orderId = (created.body as { orderId: string }).orderId;
    const controller = (admin.orders as unknown as { readonly orders: OrderController }).orders;
    expect(
      (
        await controller.recordCheckoutPayment({
          tenantId: HARNESS_TENANT,
          orderId,
          paymentRef: "pay-1",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await admin.orders.markOrderPaid(adminStaff, {
          tenantId: HARNESS_TENANT,
          orderId,
          paymentRef: "pay-1",
        })
      ).status,
    ).toBe(200);
    vi.spyOn(admin.orders, "paymentIntentOf").mockRejectedValue(new Error("payments down"));

    const response = await detail(admin, orderId);

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      paymentStatus: "paid",
      refundableBalanceMinor: 0,
      canRefund: false,
      refundable: false,
    });
  });

  it("an order with no refund keeps the ordinary no-refund shape", async () => {
    const admin = buildOrdersAdmin();
    const orderId = await placeTestOrder(admin);
    expect((await detail(admin, orderId)).body).toMatchObject({
      paymentStatus: "pending",
      refundedMinor: 0,
      refunds: [],
      canRefund: false,
    });
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("db password hunter2"))],
    [
      "answers non-200",
      () => Promise.resolve({ status: 500, body: { message: "db password hunter2" } }),
    ],
  ])(
    "is a generic 503 when the refund records read %s (never an event-only page)",
    async (_name, answer) => {
      const admin = buildOrdersAdmin();
      const orderId = await paidOrder(admin);
      vi.spyOn(admin.orders, "orderRefunds").mockImplementation(answer);

      const response = await detail(admin, orderId);

      expect(response.status).toBe(503);
      expect(JSON.stringify(response.body)).not.toContain("hunter2");
    },
  );

  it("keeps the Orders refusal for an order this shop does not have", async () => {
    const admin = buildOrdersAdmin();
    const theirs = await placeTestOrder(admin, "shop-b");
    expect((await detail(admin, theirs)).status).toBe(404);
  });
});

describe("order list DTO with the money record", () => {
  it("answers the shared status per row, the capability marker and the partial filter", async () => {
    const admin = buildOrdersAdmin();
    const unpaid = await placeTestOrder(admin);
    const partial = await paidOrder(admin);
    const full = await paidOrder(admin);
    const created = await placeTestOrder(admin);
    await recordTestRefund(admin, partial, 250);
    await recordTestRefund(admin, full, 1000);
    // Money recorded before the paid event arrived: created-only history, fully covered.
    await recordTestRefund(admin, created, 1000);

    const all = await list(admin);
    const statuses = new Map(
      (all.body as ListBody).items.map((item) => [item.id, item.paymentStatus]),
    );
    expect(statuses.get(unpaid)).toBe("pending");
    expect(statuses.get(partial)).toBe("partially_refunded");
    expect(statuses.get(full)).toBe("refunded");
    expect(statuses.get(created)).toBe("refunded");
    expect((all.body as ListBody).supportsPaymentStatusFilter).toBe(true);

    const filtered = await list(admin, { paymentStatus: "partially_refunded" });
    expect(idsOf(filtered)).toEqual([partial]);
    expect((filtered.body as ListBody).supportsPaymentStatusFilter).toBe(true);

    // The Unpaid tab owns `pending`: it excludes every order with a recorded refund, and the user's
    // partial filter never overrides it.
    expect(idsOf(await list(admin, { view: "unpaid" }))).toEqual([unpaid]);
    expect(
      idsOf(await list(admin, { view: "unpaid", paymentStatus: "partially_refunded" })),
    ).toEqual([unpaid]);
  });

  it("rejects a payment filter value the list does not offer", async () => {
    const admin = buildOrdersAdmin();
    const route = adminRoutes(admin).find(
      (candidate) => candidate.method === "GET" && candidate.path === "/orders",
    );
    const schema = route?.schema?.querystring;
    expect(schema?.safeParse({ paymentStatus: "pending" }).success).toBe(false);
    expect(schema?.safeParse({ paymentStatus: "partially_refunded" }).success).toBe(true);
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("db password hunter2"))],
    [
      "answers non-200",
      () => Promise.resolve({ status: 500, body: { message: "db password hunter2" } }),
    ],
  ])(
    "is a generic 503 when the refund totals read %s (never event-only statuses)",
    async (_name, answer) => {
      const admin = buildOrdersAdmin();
      await paidOrder(admin);
      vi.spyOn(admin.orders, "refundTotalsOf").mockImplementation(answer);

      const response = await list(admin);

      expect(response.status).toBe(503);
      expect(JSON.stringify(response.body)).not.toContain("hunter2");
    },
  );

  it("an empty page needs no totals read", async () => {
    const admin = buildOrdersAdmin();
    const totals = vi.spyOn(admin.orders, "refundTotalsOf");
    expect((await list(admin)).status).toBe(200);
    expect(totals).not.toHaveBeenCalled();
  });
});

describe("export rows and packing slips with the money record", () => {
  const exportRows = (admin: WiredAdmin, ids: readonly string[]) =>
    callRoute(orderOperationsRoutes(admin), "GET", "/orders/export-rows", {
      query: { ids: [...ids], first: 50 },
    });
  const slips = (admin: WiredAdmin, ids: readonly string[]) =>
    callRoute(orderOperationsRoutes(admin), "GET", "/orders/packing-slips", {
      query: { ids: [...ids] },
    });

  it("prints partially_refunded in the payment column", async () => {
    const admin = buildOrdersAdmin();
    const partial = await paidOrder(admin);
    await recordTestRefund(admin, partial, 250);

    const response = await exportRows(admin, [partial]);

    expect(response.status).toBe(200);
    expect(
      (response.body as { items: readonly { paymentStatus: string }[] }).items[0]?.paymentStatus,
    ).toBe("partially_refunded");
    expect((await slips(admin, [partial])).status).toBe(200);
  });

  it.each([
    ["rejects", () => Promise.reject(new Error("db password hunter2"))],
    [
      "answers non-200",
      () => Promise.resolve({ status: 500, body: { message: "db password hunter2" } }),
    ],
  ])(
    "export refuses with a generic 503 when the totals read %s (no guessed CSV)",
    async (_name, answer) => {
      const admin = buildOrdersAdmin();
      const orderId = await paidOrder(admin);
      vi.spyOn(admin.orders, "refundTotalsOf").mockImplementation(answer);

      const exported = await exportRows(admin, [orderId]);
      const printed = await slips(admin, [orderId]);

      expect(exported.status).toBe(503);
      expect(printed.status).toBe(503);
      expect(JSON.stringify([exported.body, printed.body])).not.toContain("hunter2");
    },
  );
});
