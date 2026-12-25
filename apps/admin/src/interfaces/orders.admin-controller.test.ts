import type {
  AccessControl,
  AuditEvent,
  AuditTrail,
  Permission,
  Principal,
} from "@platform/contracts";
import type { FulfillmentController } from "@platform/fulfillment";
import type { OrderController, OrderTimelineEntry } from "@platform/orders";
import type { PaymentController } from "@platform/payments";
import { logger } from "@platform/utils";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AdminGuard } from "./admin-guard";
import { OrdersAdminController, type OrderTimelineView } from "./orders.admin-controller";

const staff: Principal = { id: "staff-1", kind: "staff", roles: [], tenantId: "t-1" };

function guardAnswering(allowed: boolean): { guard: AdminGuard; asked: Permission[] } {
  const asked: Permission[] = [];
  const accessControl: AccessControl = {
    authorize: async (_principal, permission) => {
      asked.push(permission);
      return allowed;
    },
  };
  const auditTrail: AuditTrail = { record: async (_entry: AuditEvent) => undefined };
  return {
    guard: new AdminGuard({ accessControl, auditTrail, clock: { now: () => new Date(0) } }),
    asked,
  };
}

/** Fails loudly the moment a method delegates to a controller without being authorized first. */
function unreachable<T extends object>(name: string): T {
  return new Proxy(
    {},
    {
      get: (_target, property) => () => {
        throw new Error(`reached ${name}.${String(property)} without authorizing`);
      },
    },
  ) as T;
}

function controller(
  guard: AdminGuard,
  overrides: Partial<ConstructorParameters<typeof OrdersAdminController>[0]> = {},
) {
  return new OrdersAdminController({
    orders: unreachable<OrderController>("OrderController"),
    fulfillment:
      unreachable<Pick<FulfillmentController, "getByOrders" | "getAllByOrders">>(
        "FulfillmentController",
      ),
    payments:
      unreachable<
        Pick<PaymentController, "getPaymentIntent" | "refundLifecycle" | "getPaymentIntentsByIds">
      >("PaymentController"),
    guard,
    clock: { now: () => new Date("2026-07-06T10:00:00.000Z") },
    ...overrides,
  });
}

describe("OrdersAdminController", () => {
  it("guards refund facts with orders:read and forwards the exact tenant", async () => {
    const { guard, asked } = guardAnswering(true);
    const orderRefunds = vi.fn().mockResolvedValue({ status: 200, body: [] });
    const refundTotals = vi.fn().mockResolvedValue({ status: 200, body: new Map() });
    const target = controller(guard, {
      orders: { orderRefunds, refundTotals } as unknown as OrderController,
    });
    expect((await target.orderRefunds(staff, { tenantId: "t-1", orderId: "o-1" })).status).toBe(
      200,
    );
    expect(
      (await target.refundTotalsOf(staff, { tenantId: "t-1", orderIds: ["o-1"] })).status,
    ).toBe(200);
    expect(asked).toEqual(["orders:read", "orders:read"]);
    expect(orderRefunds).toHaveBeenCalledWith({ tenantId: "t-1", orderId: "o-1" });
    expect(refundTotals).toHaveBeenCalledWith({ tenantId: "t-1", orderIds: ["o-1"] });
  });
  // Every action authorizes before it delegates (ADR-0007). Walks the PROTOTYPE rather than a hand
  // written list, so a method added later is covered the day it lands.
  it("every method authorizes first: a denied caller never reaches Orders, Fulfillment or Payments", async () => {
    const { guard, asked } = guardAnswering(false);
    const target = controller(guard);
    const methods = Object.getOwnPropertyNames(OrdersAdminController.prototype).filter(
      (name) => name !== "constructor",
    );
    expect(methods).toEqual(
      expect.arrayContaining([
        "getOrder",
        "listOrders",
        "fulfillmentsOfOrders",
        "allFulfillmentsOfOrders",
        "orderLinesOfOrders",
        "paymentIntentOf",
        "paymentIntentsOf",
        "salesReport",
        "authorizeBulkAction",
        "updateOrderNote",
        "orderTimeline",
        "deleteOrderComment",
      ]),
    );

    for (const method of methods) {
      const response = await (
        target as unknown as Record<string, (...args: unknown[]) => Promise<{ status: number }>>
      )[method]?.(staff, {
        tenantId: "t-1",
        orderId: "o-1",
        orderIds: ["o-1"],
        paymentIntentId: "p-1",
        paymentIntentIds: ["p-1"],
        from: "2026-10-06",
        to: "2026-10-13",
        timezone: "Africa/Cairo",
        currency: "EGP",
        action: "archive",
      });
      expect(response?.status, method).toBe(403);
    }
    expect(asked).toHaveLength(methods.length);
  });

  describe("fulfillmentsOfOrders (Plan 3B: the orders list's fulfillment status)", () => {
    it("asks for orders:read — not fulfillment:read — and reads the whole page in one call", async () => {
      const { guard, asked } = guardAnswering(true);
      const getByOrders = vi.fn().mockResolvedValue({ status: 200, body: [] });
      const target = controller(guard, {
        fulfillment: { getByOrders, getAllByOrders: vi.fn() },
      });

      const response = await target.fulfillmentsOfOrders(staff, {
        tenantId: "t-1",
        orderIds: ["o-1", "o-2", "o-3"],
      });

      expect(response.status).toBe(200);
      expect(asked).toEqual(["orders:read"]);
      expect(getByOrders).toHaveBeenCalledTimes(1);
      expect(getByOrders).toHaveBeenCalledWith({
        tenantId: "t-1",
        orderRefs: ["o-1", "o-2", "o-3"],
      });
    });
  });

  describe("allFulfillmentsOfOrders / orderLinesOfOrders (wave 3b-1b-2: the batch reads of every status reader)", () => {
    it("allFulfillmentsOfOrders asks for orders:read — not fulfillment:read — and reads the whole page in one call", async () => {
      const { guard, asked } = guardAnswering(true);
      const getAllByOrders = vi.fn().mockResolvedValue({ status: 200, body: new Map() });
      const target = controller(guard, { fulfillment: { getByOrders: vi.fn(), getAllByOrders } });

      const response = await target.allFulfillmentsOfOrders(staff, {
        tenantId: "t-1",
        orderIds: ["o-1", "o-2"],
      });

      expect(response.status).toBe(200);
      expect(asked).toEqual(["orders:read"]);
      expect(getAllByOrders).toHaveBeenCalledTimes(1);
      expect(getAllByOrders).toHaveBeenCalledWith({ tenantId: "t-1", orderRefs: ["o-1", "o-2"] });
    });

    it("a denied caller never reaches Fulfillment (403, no read)", async () => {
      const { guard } = guardAnswering(false);
      const getAllByOrders = vi.fn();
      const target = controller(guard, { fulfillment: { getByOrders: vi.fn(), getAllByOrders } });

      const response = await target.allFulfillmentsOfOrders(staff, {
        tenantId: "t-1",
        orderIds: ["o-1"],
      });

      expect(response.status).toBe(403);
      expect(getAllByOrders).not.toHaveBeenCalled();
    });

    it("orderLinesOfOrders asks for orders:read and forwards the exact tenant and ids", async () => {
      const { guard, asked } = guardAnswering(true);
      const orderLinesOfOrders = vi.fn().mockResolvedValue({ status: 200, body: new Map() });
      const target = controller(guard, {
        orders: { orderLinesOfOrders } as unknown as OrderController,
      });

      const response = await target.orderLinesOfOrders(staff, {
        tenantId: "t-1",
        orderIds: ["o-1", "o-2"],
      });

      expect(response.status).toBe(200);
      expect(asked).toEqual(["orders:read"]);
      expect(orderLinesOfOrders).toHaveBeenCalledWith({
        tenantId: "t-1",
        orderIds: ["o-1", "o-2"],
      });
    });

    it("no production file calls the deprecated newest-only fulfillmentsOfOrders", () => {
      const root = path.resolve(__dirname, "..");
      const offenders: string[] = [];
      const walk = (directory: string): void => {
        for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
          const full = path.join(directory, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (/\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name)) {
            if (/\.fulfillmentsOfOrders\(/.test(fs.readFileSync(full, "utf8")))
              offenders.push(full);
          }
        }
      };
      walk(root);

      expect(offenders).toEqual([]);
    });
  });

  describe("salesReport (Plan 3D: the dashboard's figures)", () => {
    const shop = { timezone: "Africa/Cairo", currency: "EGP" };
    const input = { tenantId: "t-1", from: "2026-10-06", to: "2026-10-13", ...shop };
    const summary = (totalSalesMinor: number) => ({
      status: 200,
      body: { totalSalesMinor, ordersCount: 0, openOrderIds: [] },
    });

    it("asks for orders:read only, and sums the range and the one before it in the shop's zone and currency", async () => {
      const { guard, asked } = guardAnswering(true);
      const salesSummary = vi
        .fn()
        .mockResolvedValueOnce(summary(300))
        .mockResolvedValueOnce(summary(200));
      const target = controller(guard, {
        orders: { salesSummary } as unknown as OrderController,
      });

      const response = await target.salesReport(staff, input);

      expect(asked).toEqual(["orders:read"]);
      expect(salesSummary).toHaveBeenNthCalledWith(1, {
        tenantId: "t-1",
        from: "2026-10-06",
        to: "2026-10-13",
        ...shop,
        includeOpenOrderIds: true,
      });
      expect(salesSummary).toHaveBeenNthCalledWith(2, {
        tenantId: "t-1",
        from: "2026-09-29",
        to: "2026-10-06",
        ...shop,
      });
      expect(response).toEqual({
        status: 200,
        body: {
          current: { totalSalesMinor: 300, ordersCount: 0, openOrderIds: [] },
          previous: { totalSalesMinor: 200, ordersCount: 0, openOrderIds: [] },
          currency: "EGP",
          timezone: "Africa/Cairo",
        },
      });
    });

    it("compares with the range the caller names, when it names one", async () => {
      const { guard } = guardAnswering(true);
      const salesSummary = vi.fn().mockResolvedValue(summary(0));
      const target = controller(guard, {
        orders: { salesSummary } as unknown as OrderController,
      });

      await target.salesReport(staff, {
        ...input,
        previous: { from: "2026-09-01", to: "2026-09-14" },
      });

      expect(salesSummary).toHaveBeenNthCalledWith(2, {
        tenantId: "t-1",
        from: "2026-09-01",
        to: "2026-09-14",
        ...shop,
      });
    });

    it("answers the failure of the current range without reading the previous one", async () => {
      const { guard } = guardAnswering(true);
      const salesSummary = vi.fn().mockResolvedValue({ status: 422, body: {} });
      const target = controller(guard, {
        orders: { salesSummary } as unknown as OrderController,
      });

      const response = await target.salesReport(staff, input);

      expect(response.status).toBe(422);
      expect(salesSummary).toHaveBeenCalledTimes(1);
    });

    it("answers the failure of the previous range instead of a half report", async () => {
      const { guard } = guardAnswering(true);
      const salesSummary = vi
        .fn()
        .mockResolvedValueOnce(summary(300))
        .mockResolvedValueOnce({ status: 500, body: {} });
      const target = controller(guard, {
        orders: { salesSummary } as unknown as OrderController,
      });

      const response = await target.salesReport(staff, input);

      expect(response.status).toBe(500);
    });
  });

  describe("paymentIntentOf (Plan 3B: how the customer is paying)", () => {
    it("asks for orders:read and reads the intent in the caller's tenant", async () => {
      const { guard, asked } = guardAnswering(true);
      const getPaymentIntent = vi.fn().mockResolvedValue({ status: 200, body: {} });
      const target = controller(guard, {
        payments: { getPaymentIntent, refundLifecycle: vi.fn(), getPaymentIntentsByIds: vi.fn() },
      });

      const response = await target.paymentIntentOf(staff, {
        tenantId: "t-1",
        paymentIntentId: "intent-1",
      });

      expect(response.status).toBe(200);
      expect(asked).toEqual(["orders:read"]);
      expect(getPaymentIntent).toHaveBeenCalledWith({
        tenantId: "t-1",
        paymentIntentId: "intent-1",
      });
    });
  });

  // G-127: "Refund" on the order page moves money through Payments, then records it on the order's money record.
  describe("refundOrder (refund the linked payment, then record the refund; the lifecycle never changes)", () => {
    const input = { tenantId: "t-1", orderId: "o-1" };
    const AT = new Date("2026-07-06T10:00:00.000Z");
    const REFUND_ID = "refund-1";

    interface IntentRefund {
      id: string;
      status: string;
      key?: string;
      amountMinor: number;
    }
    interface Options {
      order?: { status?: string; paymentRef?: string | null; events?: string[] } | null;
      records?: readonly number[] | "reject" | "non200";
      intent?: {
        status?: string;
        refundableMinor?: number;
        amountMinor?: number;
        refunds?: IntentRefund[];
      } | null;
      intentRead?: "reject";
      lifecycle?: ReturnType<typeof vi.fn>;
      recordRefund?: ReturnType<typeof vi.fn>;
      /** What the read-back after the refund finds: the completed refund (default) or something else. */
      readBack?: "missing" | "pending" | "reject";
    }

    const refundRow = (refund: IntentRefund) => ({
      id: { toString: () => refund.id },
      status: refund.status,
      idempotencyKey: refund.key,
      amount: { amountMinor: refund.amountMinor, currency: "EGP" },
      occurredAt: AT,
    });

    function setup(options: Options = {}) {
      const { guard, asked } = guardAnswering(true);
      const calls: string[] = [];
      const total = 10_000;
      const getOrder = vi.fn().mockImplementation(() => {
        calls.push("orders.getOrder");
        if (options.order === null) {
          return Promise.resolve({ status: 404, body: { message: "Order not found" } });
        }
        const order = options.order ?? {};
        return Promise.resolve({
          status: 200,
          body: {
            id: { toString: () => "o-1" },
            status: order.status ?? "payment_received",
            ...(order.paymentRef === null ? {} : { paymentRef: order.paymentRef ?? "intent-1" }),
            history: (order.events ?? ["created", "payment_received"]).map((type) => ({
              type,
              occurredAt: AT,
            })),
            totalAmount: () => ({ amountMinor: total }),
          },
        });
      });
      const orderRefunds = vi.fn().mockImplementation(() => {
        calls.push("orders.orderRefunds");
        if (options.records === "reject") return Promise.reject(new Error("db password hunter2"));
        if (options.records === "non200") {
          return Promise.resolve({ status: 500, body: { message: "db password hunter2" } });
        }
        return Promise.resolve({
          status: 200,
          body: (options.records ?? []).map((amountMinor) => ({ amountMinor })),
        });
      });
      const refund = vi.fn().mockImplementation(() => {
        calls.push("orders.refund");
        return Promise.resolve({ status: 200, body: { orderId: "o-1", status: "refunded" } });
      });
      const recordRefund =
        options.recordRefund ??
        vi.fn().mockImplementation(() => {
          calls.push("orders.recordRefund");
          return Promise.resolve({
            status: 200,
            body: { recorded: true, orderId: "o-1", recordId: "rec-1" },
          });
        });
      const lifecycle =
        options.lifecycle ??
        vi.fn().mockImplementation(() => {
          calls.push("payments.refundLifecycle");
          return Promise.resolve({
            status: 200,
            body: {
              paymentIntentId: "intent-1",
              status: "partially_refunded",
              refundId: REFUND_ID,
            },
          });
        });
      let reads = 0;
      const getPaymentIntent = vi.fn().mockImplementation(() => {
        calls.push("payments.getPaymentIntent");
        reads += 1;
        if (options.intent === null) return Promise.resolve({ status: 404, body: {} });
        if (reads === 1 && options.intentRead === "reject") {
          return Promise.reject(new Error("db password hunter2"));
        }
        const refunds = options.intent?.refunds ?? [];
        const base = {
          status: { value: options.intent?.status ?? "captured" },
          amount: { amountMinor: options.intent?.amountMinor ?? total, currency: "EGP" },
          refundableMinorAt: () => options.intent?.refundableMinor ?? total,
        };
        if (reads === 1)
          return Promise.resolve({
            status: 200,
            body: { ...base, refunds: refunds.map(refundRow) },
          });
        // The read-back: the lifecycle's refund, completed, with the key and amount it was called with.
        if (options.readBack === "reject") return Promise.reject(new Error("payments down"));
        const call = lifecycle.mock.calls[0]?.[0] as
          { idempotencyKey: string; amountMinor: number } | undefined;
        const completed: IntentRefund[] =
          options.readBack === "missing" || call === undefined
            ? refunds
            : [
                ...refunds.filter((existing) => existing.key !== call.idempotencyKey),
                {
                  id: REFUND_ID,
                  status: options.readBack === "pending" ? "pending" : "completed",
                  key: call.idempotencyKey,
                  amountMinor: call.amountMinor,
                },
              ];
        return Promise.resolve({
          status: 200,
          body: { ...base, refunds: completed.map(refundRow) },
        });
      });
      const target = controller(guard, {
        orders: { getOrder, orderRefunds, refund, recordRefund } as unknown as OrderController,
        payments: {
          getPaymentIntent,
          refundLifecycle: lifecycle,
          getPaymentIntentsByIds: vi.fn(),
        },
      });
      return { target, calls, asked, refund, recordRefund, lifecycle, getPaymentIntent };
    }

    const FULL_FLOW = [
      "orders.getOrder",
      "orders.orderRefunds",
      "payments.getPaymentIntent",
      "payments.refundLifecycle",
      "payments.getPaymentIntent",
      "orders.recordRefund",
    ];

    it("asks for orders:refund only, refunds the intent's REMAINING balance, records it, and leaves the lifecycle alone", async () => {
      const { target, calls, asked, lifecycle, recordRefund, refund } = setup({
        intent: { refundableMinor: 3998 },
      });

      const response = await target.refundOrder(staff, input);

      expect(response).toEqual({
        status: 200,
        body: {
          orderId: "o-1",
          status: "payment_received",
          refundId: REFUND_ID,
          refundedMinor: 3998,
        },
      });
      expect(asked).toEqual(["orders:refund"]);
      expect(lifecycle).toHaveBeenCalledWith({
        tenantId: "t-1",
        paymentIntentId: "intent-1",
        amountMinor: 3998,
        currency: "EGP",
        idempotencyKey: "o-1:order-refund:0",
      });
      expect(recordRefund).toHaveBeenCalledWith({
        tenantId: "t-1",
        orderId: "o-1",
        paymentIntentId: "intent-1",
        paymentRefundId: REFUND_ID,
        amountMinor: 3998,
        currency: "EGP",
        refundedAt: AT,
        source: "order_route",
      });
      expect(calls).toEqual(FULL_FLOW);
      expect(refund).not.toHaveBeenCalled(); // no `refunded` history event, no status change
    });

    it("after a partial refund from elsewhere, refunds only what is left (7500 of 10000)", async () => {
      const { target, lifecycle } = setup({ records: [2500], intent: { refundableMinor: 7500 } });
      const response = await target.refundOrder(staff, input);
      expect(response.status).toBe(200);
      expect(lifecycle).toHaveBeenCalledWith(expect.objectContaining({ amountMinor: 7500 }));
    });

    it("a delivered, collected order (any lifecycle status) is refundable: money decides, not the status", async () => {
      const { target, lifecycle } = setup({
        order: { status: "delivered", events: ["created", "payment_received", "delivered"] },
      });
      expect((await target.refundOrder(staff, input)).status).toBe(200);
      expect(lifecycle).toHaveBeenCalledTimes(1);
    });

    it("leaves the order untouched when Payments refuses the refund", async () => {
      const lifecycle = vi.fn().mockResolvedValue({
        status: 409,
        body: { message: "Refund exceeds the captured amount" },
      });
      const { target, recordRefund } = setup({ lifecycle });

      const response = await target.refundOrder(staff, input);

      expect(response.status).toBe(409);
      expect(recordRefund).not.toHaveBeenCalled();
    });

    it("never passes a 202 (not confirmed) on as success: 409 REFUND_UNCONFIRMED, nothing read back or recorded", async () => {
      const lifecycle = vi.fn().mockResolvedValue({
        status: 202,
        body: {
          paymentIntentId: "intent-1",
          status: "captured",
          refundId: REFUND_ID,
          state: "unconfirmed",
          amountMinor: 10000,
          currency: "EGP",
        },
      });
      const { target, recordRefund, getPaymentIntent } = setup({ lifecycle });

      const response = await target.refundOrder(staff, input);

      expect(response).toEqual({
        status: 409,
        body: {
          code: "REFUND_UNCONFIRMED",
          message:
            "We couldn't confirm whether this refund was paid. Check your payment provider before doing anything else.",
          refundId: REFUND_ID,
          amountMinor: 10000,
          currency: "EGP",
        },
      });
      expect(getPaymentIntent).toHaveBeenCalledTimes(1);
      expect(recordRefund).not.toHaveBeenCalled();
    });

    it.each(["REFUND_REFUSED", "REFUND_UNCONFIRMED"])(
      "passes Payments' 409 %s through and records nothing",
      async (code) => {
        const answer = { status: 409, body: { code, message: "m" } };
        const { target, recordRefund } = setup({ lifecycle: vi.fn().mockResolvedValue(answer) });
        expect(await target.refundOrder(staff, input)).toEqual(answer);
        expect(recordRefund).not.toHaveBeenCalled();
      },
    );

    it("answers 502 without the provider's message and records nothing when the provider fails", async () => {
      const lifecycle = vi.fn().mockRejectedValue(new Error("psp said: card 4242 declined"));
      const { target, recordRefund } = setup({ lifecycle });

      const response = await target.refundOrder(staff, input);

      expect(response.status).toBe(502);
      expect(JSON.stringify(response.body)).not.toContain("4242");
      expect(recordRefund).not.toHaveBeenCalled();
    });

    describe("legacy order with no linked payment", () => {
      it("a legacy paid order keeps today's path: only the order refund", async () => {
        const { target, calls } = setup({
          order: { status: "paid", paymentRef: null, events: ["placed", "paid"] },
        });
        const response = await target.refundOrder(staff, input);
        expect(response.status).toBe(200);
        expect(calls).toEqual(["orders.getOrder", "orders.orderRefunds", "orders.refund"]);
      });

      it("refuses a paid-state order that has no payment to refund, changing nothing", async () => {
        const { target, calls } = setup({ order: { paymentRef: null } });
        const response = await target.refundOrder(staff, input);
        expect(response).toEqual({
          status: 409,
          body: { message: "This order has no payment to refund", code: "NOT_REFUNDABLE" },
        });
        expect(calls).toEqual(["orders.getOrder", "orders.orderRefunds"]);
      });
    });

    describe("refusals are flat { message, code: NOT_REFUNDABLE } and never reach Payments' lifecycle", () => {
      it.each(["created", "cancelled", "authorized"])(
        "refuses when the linked payment is %s: there is no captured money to give back",
        async (status) => {
          const { target, lifecycle, recordRefund } = setup({ intent: { status } });
          const response = await target.refundOrder(staff, input);
          expect(response.status).toBe(409);
          expect(response.body).toMatchObject({ code: "NOT_REFUNDABLE" });
          expect(lifecycle).not.toHaveBeenCalled();
          expect(recordRefund).not.toHaveBeenCalled();
        },
      );

      it("a partially_refunded intent with a balance IS refundable", async () => {
        const { target, lifecycle } = setup({
          records: [2500],
          intent: { status: "partially_refunded", refundableMinor: 7500 },
        });
        expect((await target.refundOrder(staff, input)).status).toBe(200);
        expect(lifecycle).toHaveBeenCalledTimes(1);
      });

      it("balance 0 (nothing left on the intent): 409 NOT_REFUNDABLE, no lifecycle call", async () => {
        const { target, lifecycle } = setup({ intent: { refundableMinor: 0 } });
        const response = await target.refundOrder(staff, input);
        expect(response).toEqual({
          status: 409,
          body: { message: "Nothing left to refund on this order", code: "NOT_REFUNDABLE" },
        });
        expect(lifecycle).not.toHaveBeenCalled();
      });

      it("an intent already refunded with no pending attempt is not refunded again (the consumer records it)", async () => {
        const { target, lifecycle, recordRefund } = setup({
          intent: {
            status: "refunded",
            refundableMinor: 0,
            refunds: [
              { id: "r-0", status: "completed", key: "o-1:order-refund:0", amountMinor: 10000 },
            ],
          },
        });
        const response = await target.refundOrder(staff, input);
        expect(response.status).toBe(409);
        expect(lifecycle).not.toHaveBeenCalled();
        expect(recordRefund).not.toHaveBeenCalled();
      });

      it("an order not yet marked paid (collection recorded on the intent only) is not refundable", async () => {
        const { target, lifecycle } = setup({
          order: { status: "payment_requested", events: ["created", "payment_requested"] },
        });
        expect((await target.refundOrder(staff, input)).status).toBe(409);
        expect(lifecycle).not.toHaveBeenCalled();
      });

      it("records that already cover the total (a refund on ANOTHER intent) refuse, even though this intent still reports a balance", async () => {
        const { target, lifecycle } = setup({
          records: [10_000],
          intent: { status: "captured", refundableMinor: 10_000 },
        });
        const response = await target.refundOrder(staff, input);
        expect(response.status).toBe(409);
        expect(response.body).toMatchObject({ code: "NOT_REFUNDABLE" });
        expect(lifecycle).not.toHaveBeenCalled();
      });

      it("a missing payment intent is a refusal, not a refund", async () => {
        const { target, lifecycle } = setup({ intent: null });
        const response = await target.refundOrder(staff, input);
        expect(response.status).toBe(409);
        expect(lifecycle).not.toHaveBeenCalled();
      });
    });

    describe("R1: a pending attempt of this route is resumed BEFORE the fresh-attempt gates", () => {
      it("a pending refund for the whole captured amount (remainder 0) resumes with its own key and reserved amount", async () => {
        const { target, lifecycle, recordRefund, refund } = setup({
          intent: {
            refundableMinor: 0,
            refunds: [
              { id: REFUND_ID, status: "pending", key: "o-1:order-refund:0", amountMinor: 10000 },
            ],
          },
        });

        const response = await target.refundOrder(staff, input);

        expect(response.status).toBe(200);
        expect(lifecycle).toHaveBeenCalledWith({
          tenantId: "t-1",
          paymentIntentId: "intent-1",
          amountMinor: 10000,
          currency: "EGP",
          idempotencyKey: "o-1:order-refund:0",
        });
        expect(recordRefund).toHaveBeenCalledTimes(1);
        expect(recordRefund).toHaveBeenCalledWith(
          expect.objectContaining({
            paymentRefundId: REFUND_ID,
            amountMinor: 10000,
            source: "order_route",
          }),
        );
        expect(refund).not.toHaveBeenCalled();
      });

      it("a pending UNSUFFIXED legacy route key is reused exactly", async () => {
        const { target, lifecycle, recordRefund } = setup({
          intent: {
            refundableMinor: 0,
            refunds: [
              { id: REFUND_ID, status: "pending", key: "o-1:order-refund", amountMinor: 10000 },
            ],
          },
        });
        expect((await target.refundOrder(staff, input)).status).toBe(200);
        expect(lifecycle).toHaveBeenCalledWith(
          expect.objectContaining({ idempotencyKey: "o-1:order-refund", amountMinor: 10000 }),
        );
        expect(recordRefund).toHaveBeenCalledWith(
          expect.objectContaining({ source: "order_route" }),
        );
      });

      it("resumes even when another refund's completion made the intent report refunded", async () => {
        const { target, lifecycle } = setup({
          intent: {
            status: "refunded",
            refundableMinor: 0,
            refunds: [
              { id: "r-0", status: "completed", key: "elsewhere", amountMinor: 5000 },
              { id: REFUND_ID, status: "pending", key: "o-1:order-refund:0", amountMinor: 5000 },
            ],
          },
        });
        expect((await target.refundOrder(staff, input)).status).toBe(200);
        expect(lifecycle).toHaveBeenCalledWith(
          expect.objectContaining({ idempotencyKey: "o-1:order-refund:0", amountMinor: 5000 }),
        );
      });

      it("a failed route attempt with positive capacity gets a fresh count-suffixed key, never the failed key", async () => {
        const { target, lifecycle } = setup({
          intent: {
            refundableMinor: 10000,
            refunds: [
              { id: "r-f", status: "failed", key: "o-1:order-refund:0", amountMinor: 10000 },
            ],
          },
        });
        expect((await target.refundOrder(staff, input)).status).toBe(200);
        expect(lifecycle).toHaveBeenCalledWith(
          expect.objectContaining({ idempotencyKey: "o-1:order-refund:1", amountMinor: 10000 }),
        );
      });

      it("counts completed and failed attempts of this route (and the legacy key), not other keys", async () => {
        const { target, lifecycle } = setup({
          records: [2500],
          intent: {
            refundableMinor: 7500,
            refunds: [
              { id: "r-a", status: "completed", key: "o-1:order-refund", amountMinor: 2500 },
              { id: "r-b", status: "failed", key: "o-1:order-refund:1", amountMinor: 7500 },
              { id: "r-c", status: "completed", key: "someone-else", amountMinor: 1 },
            ],
          },
        });
        await target.refundOrder(staff, input);
        expect(lifecycle).toHaveBeenCalledWith(
          expect.objectContaining({ idempotencyKey: "o-1:order-refund:2", amountMinor: 7500 }),
        );
      });

      it("no pending attempt and remainder 0 is a 409 with no lifecycle call", async () => {
        const { target, lifecycle } = setup({ intent: { refundableMinor: 0 } });
        expect((await target.refundOrder(staff, input)).status).toBe(409);
        expect(lifecycle).not.toHaveBeenCalled();
      });
    });

    describe("R4: required refund facts fail closed", () => {
      it.each(["reject", "non200"] as const)(
        "refuses with a generic 503 and no money call when the refund records read fails (%s)",
        async (records) => {
          const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);
          try {
            const { target, calls, lifecycle } = setup({ records });
            const response = await target.refundOrder(staff, input);
            expect(response.status).toBe(503);
            expect(JSON.stringify(response.body)).not.toContain("hunter2");
            expect(lifecycle).not.toHaveBeenCalled();
            expect(calls).toEqual(["orders.getOrder", "orders.orderRefunds"]);
          } finally {
            errorLog.mockRestore();
          }
        },
      );

      it("a legacy no-payment order also refuses when the records are unavailable (never refunds on a guess)", async () => {
        const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);
        try {
          const { target, refund } = setup({
            order: { status: "paid", paymentRef: null, events: ["placed", "paid"] },
            records: "non200",
          });
          expect((await target.refundOrder(staff, input)).status).toBe(503);
          expect(refund).not.toHaveBeenCalled();
        } finally {
          errorLog.mockRestore();
        }
      });

      it("refuses with 503 and no money call when the intent read rejects", async () => {
        const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);
        try {
          const { target, lifecycle } = setup({ intentRead: "reject" });
          const response = await target.refundOrder(staff, input);
          expect(response.status).toBe(503);
          expect(JSON.stringify(response.body)).not.toContain("hunter2");
          expect(lifecycle).not.toHaveBeenCalled();
        } finally {
          errorLog.mockRestore();
        }
      });
    });

    describe("after the money moved: never a silent success, never a rewritten outcome", () => {
      const quietly = async (run: () => Promise<void>) => {
        const errorLog = vi.spyOn(logger, "error").mockImplementation(() => undefined);
        try {
          await run();
        } finally {
          errorLog.mockRestore();
        }
      };

      it("a throwing recorder answers an error (REFUND_NOT_RECORDED), not 200 and not a retry of the money", async () => {
        await quietly(async () => {
          const recordRefund = vi.fn().mockRejectedValue(new Error("db password hunter2"));
          const { target, lifecycle } = setup({ recordRefund });
          const response = await target.refundOrder(staff, input);
          expect(response.status).toBe(500);
          expect(response.body).toMatchObject({ code: "REFUND_NOT_RECORDED" });
          expect(JSON.stringify(response.body)).not.toContain("hunter2");
          expect(lifecycle).toHaveBeenCalledTimes(1);
        });
      });

      it("a non-200 recorder response is not rewritten as a successful recording", async () => {
        await quietly(async () => {
          const recordRefund = vi
            .fn()
            .mockResolvedValue({ status: 422, body: { message: "Invalid order refund" } });
          const { target } = setup({ recordRefund });
          const response = await target.refundOrder(staff, input);
          expect(response.status).toBe(500);
          expect(response.body).toMatchObject({ code: "REFUND_NOT_RECORDED" });
        });
      });

      it.each(["missing", "pending", "reject"] as const)(
        "a refund that cannot be read back as completed (%s) is not recorded and not a success",
        async (readBack) => {
          await quietly(async () => {
            const { target, recordRefund } = setup({ readBack });
            const response = await target.refundOrder(staff, input);
            expect(response.status).toBe(500);
            expect(response.body).toMatchObject({ code: "REFUND_NOT_RECORDED" });
            expect(recordRefund).not.toHaveBeenCalled();
          });
        },
      );

      it("a lifecycle answer with no refund id cannot be recorded", async () => {
        await quietly(async () => {
          const lifecycle = vi
            .fn()
            .mockResolvedValue({ status: 200, body: { status: "refunded" } });
          const { target, recordRefund } = setup({ lifecycle });
          expect((await target.refundOrder(staff, input)).status).toBe(500);
          expect(recordRefund).not.toHaveBeenCalled();
        });
      });

      it("a duplicate recording (the consumer won) is a success", async () => {
        const recordRefund = vi
          .fn()
          .mockResolvedValue({ status: 200, body: { recorded: false, reason: "duplicate" } });
        const { target } = setup({ recordRefund });
        expect((await target.refundOrder(staff, input)).status).toBe(200);
      });

      it.each(["order_not_found", "currency_mismatch"])(
        "an acknowledged %s is still the refund's success and is logged under a stable key",
        async (reason) => {
          const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
          try {
            const recordRefund = vi
              .fn()
              .mockResolvedValue({ status: 200, body: { recorded: false, reason } });
            const { target } = setup({ recordRefund });
            expect((await target.refundOrder(staff, input)).status).toBe(200);
            expect(warn).toHaveBeenCalledWith(
              "orders.refund_record.acknowledged_anomaly",
              expect.objectContaining({ orderId: "o-1", reason }),
            );
          } finally {
            warn.mockRestore();
          }
        },
      );
    });

    it("answers the order lookup's own failure when the order does not exist", async () => {
      const { target, calls } = setup({ order: null });

      const response = await target.refundOrder(staff, input);

      expect(response.status).toBe(404);
      expect(calls).toEqual(["orders.getOrder"]);
    });
  });
  describe("archive (order operations Part 1)", () => {
    it("archive and unarchive ask for orders:archive and pass the input through", async () => {
      const { guard, asked } = guardAnswering(true);
      const archiveOrders = vi.fn().mockResolvedValue({ status: 200, body: { results: [] } });
      const unarchiveOrders = vi.fn().mockResolvedValue({ status: 200, body: { results: [] } });
      const target = controller(guard, {
        orders: { archiveOrders, unarchiveOrders } as unknown as OrderController,
      });
      const input = { tenantId: "t-1", orderIds: ["o-1"], actorRef: "staff-1" };

      await target.archiveOrders(staff, input);
      await target.unarchiveOrders(staff, input);

      expect(asked).toEqual(["orders:archive", "orders:archive"]);
      expect(archiveOrders).toHaveBeenCalledWith(input);
      expect(unarchiveOrders).toHaveBeenCalledWith(input);
    });

    it("reads annotations under orders:read", async () => {
      const { guard, asked } = guardAnswering(true);
      const orderAnnotations = vi.fn().mockResolvedValue({ status: 200, body: new Map() });
      const target = controller(guard, {
        orders: { orderAnnotations } as unknown as OrderController,
      });

      await target.orderAnnotations(staff, { tenantId: "t-1", orderIds: ["o-1"] });

      expect(asked).toEqual(["orders:read"]);
      expect(orderAnnotations).toHaveBeenCalledWith({ tenantId: "t-1", orderIds: ["o-1"] });
    });
  });

  describe("paymentIntentsOf (order operations Part 1)", () => {
    it("asks for orders:read and reads every intent in one call", async () => {
      const { guard, asked } = guardAnswering(true);
      const getPaymentIntentsByIds = vi.fn().mockResolvedValue({ status: 200, body: [] });
      const target = controller(guard, {
        payments: { getPaymentIntentsByIds } as unknown as Pick<
          PaymentController,
          "getPaymentIntent" | "refundLifecycle" | "getPaymentIntentsByIds"
        >,
      });

      await target.paymentIntentsOf(staff, { tenantId: "t-1", paymentIntentIds: ["p-1", "p-2"] });

      expect(asked).toEqual(["orders:read"]);
      expect(getPaymentIntentsByIds).toHaveBeenCalledWith({
        tenantId: "t-1",
        paymentIntentIds: ["p-1", "p-2"],
      });
    });
  });

  describe("authorizeBulkAction (order operations Part 1)", () => {
    it.each([
      ["archive", "orders:archive"],
      ["unarchive", "orders:archive"],
      ["fulfill", "fulfillment:create"],
      ["capture_payments", "orders:request_payment_capture"],
      ["mark_cod_collected", "payments:confirm_cod_collection"],
      ["add_tags", "orders:tag"],
      ["remove_tags", "orders:tag"],
    ] as const)("%s asks for %s", async (action, permission) => {
      const { guard, asked } = guardAnswering(true);
      expect(await controller(guard).authorizeBulkAction(staff, { action })).toBeNull();
      expect(asked).toEqual([permission]);
    });

    it("answers 403 when the caller lacks the action's permission", async () => {
      const { guard } = guardAnswering(false);
      expect(
        (await controller(guard).authorizeBulkAction(staff, { action: "archive" }))?.status,
      ).toBe(403);
    });
  });
});

describe("notes, tags and comments (order operations Part 2)", () => {
  it.each([
    ["updateOrderNote", "orders:edit_note"],
    ["addOrderTags", "orders:tag"],
    ["removeOrderTags", "orders:tag"],
    ["suggestOrderTags", "orders:read"],
    ["addOrderComment", "orders:comment"],
    ["editOrderComment", "orders:comment"],
  ] as const)(
    "%s asks for %s and writes as the signed-in principal",
    async (method, permission) => {
      const { guard, asked } = guardAnswering(true);
      const delegate = vi.fn().mockResolvedValue({ status: 200, body: {} });
      const target = controller(guard, {
        orders: { [method]: delegate } as unknown as OrderController,
      });
      const call = (
        target[method] as unknown as (
          principal: Principal,
          input: Record<string, unknown>,
        ) => Promise<{ status: number }>
      ).bind(target);

      const response = await call(staff, { tenantId: "t-1", actorRef: "someone-else" });

      expect(response.status).toBe(200);
      expect(asked).toEqual([permission]);
      if (method !== "suggestOrderTags") {
        expect(delegate.mock.calls[0]?.[0]).toMatchObject({ actorRef: "staff-1" });
      }
    },
  );

  it("deleteOrderComment asks orders:comment, then probes comments:moderate and passes the answer on", async () => {
    for (const moderator of [true, false]) {
      const asked: Permission[] = [];
      const accessControl: AccessControl = {
        authorize: async (_principal, permission) => {
          asked.push(permission);
          return permission === "orders:comment" || moderator;
        },
      };
      const guard = new AdminGuard({
        accessControl,
        auditTrail: { record: async () => undefined },
        clock: { now: () => new Date(0) },
      });
      const deleteOrderComment = vi.fn().mockResolvedValue({ status: 200, body: {} });
      const target = controller(guard, {
        orders: { deleteOrderComment } as unknown as OrderController,
      });

      await target.deleteOrderComment(staff, { tenantId: "t-1", orderId: "o-1", entryId: "e-1" });

      expect(asked).toEqual(["orders:comment", "comments:moderate"]);
      expect(deleteOrderComment).toHaveBeenCalledWith({
        tenantId: "t-1",
        orderId: "o-1",
        entryId: "e-1",
        actorRef: "staff-1",
        canModerate: moderator,
      });
    }
  });

  it("orderTimeline answers the entries with this viewer's moderation flag, and records no audit row for the probe", async () => {
    const recorded: AuditEvent[] = [];
    const guard = new AdminGuard({
      accessControl: { authorize: async () => true },
      auditTrail: { record: async (entry) => void recorded.push(entry) },
      clock: { now: () => new Date(0) },
    });
    const orderTimeline = vi.fn().mockResolvedValue({ status: 200, body: [{ id: "e-1" }] });
    const target = controller(guard, { orders: { orderTimeline } as unknown as OrderController });

    const response = await target.orderTimeline(staff, { tenantId: "t-1", orderId: "o-1" });

    expect(response).toEqual({
      status: 200,
      body: { entries: [{ id: "e-1" }], canModerate: true },
    });
    expect(recorded.map((entry) => entry.permission)).toEqual(["orders:read"]);
  });

  it("orderTimeline never hands on a deleted comment's text (the timeline list path)", async () => {
    const { guard } = guardAnswering(true);
    const at = new Date("2026-10-19T09:00:00.000Z");
    const line = (id: string, deletedAt: Date | null): OrderTimelineEntry => ({
      id,
      orderId: "o-1",
      kind: "comment",
      authorRef: "staff-2",
      authorName: "Mona",
      body: `secret ${id}`,
      data: {},
      createdAt: at,
      editedAt: null,
      deletedAt,
    });
    const orderTimeline = vi
      .fn()
      .mockResolvedValue({ status: 200, body: [line("e-1", at), line("e-2", null)] });
    const target = controller(guard, { orders: { orderTimeline } as unknown as OrderController });

    const response = await target.orderTimeline(staff, { tenantId: "t-1", orderId: "o-1" });
    const view = response.body as OrderTimelineView;

    expect(view.entries.map((entry) => [entry.id, entry.body])).toEqual([
      ["e-1", null],
      ["e-2", "secret e-2"],
    ]);
    expect(JSON.stringify(view)).not.toContain("secret e-1");
  });
});
