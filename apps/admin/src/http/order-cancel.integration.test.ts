import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import type { FulfillmentController } from "@platform/fulfillment";
import type { InventoryController } from "@platform/inventory";
import { PrismaOrderCancellationRepository, type OrderController } from "@platform/orders";
import type { PaymentController } from "@platform/payments";
import { InMemoryCarrierCredentialVault, type ShippingController } from "@platform/shipping";
import { fakeRegistration } from "@platform/shipping/testing";
import { logger } from "@platform/utils";
import { adminStaff, HARNESS_TENANT as tenantId } from "./testing/orders-harness";
import {
  refundHttpHarness,
  ScriptedRefundProvider,
  type HttpAnswer,
  type RefundHttpHarness,
} from "./testing/refund-http-harness";

/**
 * Wave 3b-3: an order being cancelled while someone else ships, refunds, labels or pays it, on a real PostgreSQL and
 * through the real routes. The in-memory graph has no locks and no rollback; this proves both. Gated on
 * `DATABASE_URL_TEST` (a throwaway database).
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const ROUNDS = 6;
/**
 * How long the other side waits, in ms; below zero, the cancellation waits instead. The two ends make each side finish
 * first at least once on any machine, the middle makes them meet.
 */
const HEAD_START = [-1_500, -40, 0, 0, 15, 40, 80, 160, 1_500] as const;

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
type Delayed = <T>(work: () => Promise<T>) => Promise<T>;
const delayed =
  (ms: number): Delayed =>
  async (work) => {
    await wait(Math.max(0, ms));
    return work();
  };
/** The cancellation (`first`) against the other side (`after`), once per head start; answers which outcomes were seen. */
async function race(
  round: (after: Delayed, first: Delayed) => Promise<boolean>,
): Promise<ReadonlySet<boolean>> {
  const seen = new Set<boolean>();
  for (const ms of HEAD_START) seen.add(await round(delayed(ms), delayed(-ms)));
  return seen;
}
const BOTH = new Set([true, false]);
const TOTAL = 2_000;

const inner = <T>(facade: unknown, name: string): T => (facade as Record<string, T>)[name] as T;

describe.runIf(Boolean(databaseUrl))("cancelling an order on a real database", () => {
  let prisma: Database;
  let h: RefundHttpHarness;
  let provider: ScriptedRefundProvider;
  let stock: InventoryController;
  let fulfillment: FulfillmentController;
  let shipping: ShippingController;
  let payments: PaymentController;
  let warehouseId: string;
  let asked = 0;
  const carrier = fakeRegistration();

  beforeAll(async () => {
    prisma = createTestPrismaClient(databaseUrl);
    for (const level of ["info", "warn", "error"] as const) {
      vi.spyOn(logger, level).mockImplementation(() => undefined);
    }
    provider = new ScriptedRefundProvider();
    h = await refundHttpHarness(provider, {
      prisma,
      tenantId,
      idGenerator: { generate: () => crypto.randomUUID() },
      partialFulfillmentEnabled: true,
      notifications: { notify: () => Promise.resolve() },
      carrierRegistrations: [carrier.registration],
      carrierCredentialVault: new InMemoryCarrierCredentialVault(),
    });
    stock = inner(h.admin.inventory, "inventory");
    fulfillment = inner(h.admin.fulfillment, "fulfillment");
    shipping = inner(h.admin.shipping, "shipping");
    payments = inner(h.admin.payments, "payments");
    const registered = await h.admin.inventory.registerWarehouse(adminStaff, {
      tenantId,
      name: "Cairo",
      code: `C${crypto.randomUUID().slice(0, 6)}`,
    });
    ({ warehouseId } = registered.body as { readonly warehouseId: string });
    const connected = await shipping.updateCarrierSettings({
      tenantId,
      carrierKey: "bosta",
      enabled: true,
      credentials: { apiKey: "key" },
    });
    expect(connected.status).toBe(200);
  }, 60_000);
  beforeEach(() => {
    expect.hasAssertions();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await prisma.$disconnect();
    await h.close();
  });

  interface Placed {
    readonly orderId: string;
    readonly paymentIntentId: string;
    readonly productId: string;
    readonly fulfillmentOrderId: string;
  }
  /** Two toys, held in stock, on one fulfilment that has not shipped. */
  async function place(unpaid = false): Promise<Placed> {
    const [productId, variantId] = [crypto.randomUUID(), crypto.randomUUID()];
    const { orderId, paymentIntentId } = await h.paidOrder("stripe", {
      quantity: 2,
      item: { productId, variantRef: variantId },
      unpaid,
    });
    const row = { tenantId, productId, variantId, warehouseId };
    await stock.receive({ ...row, quantity: 5 });
    await stock.reserve({ ...row, quantity: 2, reference: orderId });
    const line = await prisma.orderItem.findFirstOrThrow({ where: { tenantId, orderId } });
    const created = await fulfillment.create({
      tenantId,
      orderRef: orderId,
      items: [{ productRef: productId, variantRef: variantId, quantity: 2, orderItemRef: line.id }],
    });
    expect(created.status).toBe(201);
    const { fulfillmentOrderId } = created.body as { readonly fulfillmentOrderId: string };
    asked = provider.refunds.length;
    return { orderId, paymentIntentId, productId, fulfillmentOrderId };
  }
  const cancel = ({ orderId }: Placed, body: Record<string, unknown> = {}): Promise<HttpAnswer> =>
    h.send("POST", `/orders/${orderId}/cancel`, {
      body: {
        attemptId: crypto.randomUUID(),
        reason: "customer",
        notifyCustomer: false,
        refund: "now",
        expectedRefundMinor: TOTAL,
        ...body,
      },
    });
  const NONE = { refund: "none", expectedRefundMinor: undefined };
  const factsOf = async ({ orderId, productId, fulfillmentOrderId }: Placed) => {
    const events = await prisma.orderEvent.findMany({ where: { tenantId, orderId } });
    const item = await prisma.inventoryItem.findFirstOrThrow({
      where: { tenantId, productRef: productId },
    });
    const held = await prisma.reservation.aggregate({
      where: { tenantId, reference: orderId },
      _sum: { quantity: true },
    });
    const work = await prisma.fulfillmentOrder.findUniqueOrThrow({
      where: { id: fulfillmentOrderId },
    });
    return {
      cancelled: events.filter((event) => event.type === "cancelled").length,
      rows: await prisma.orderCancellation.count({ where: { tenantId, orderId } }),
      requests: await prisma.orderRefundRequest.count({ where: { tenantId, orderId } }),
      onHand: item.onHand,
      held: held._sum.quantity ?? 0,
      fulfilment: work.status,
    };
  };
  /** The money itself, before the order hears of it: in production an order is marked paid only once this is done. */
  const capture = async ({ orderId, paymentIntentId }: Placed): Promise<void> => {
    const ref = { tenantId, paymentIntentId };
    await payments.advance({ ...ref, toStatus: "processing" });
    await payments.authorize({
      ...ref,
      pspReference: `psp-${orderId}`,
      paymentMethodToken: "tok_visa",
      authorizedAmountMinor: TOTAL,
    });
    expect((await payments.captureLifecycle(ref)).status).toBe(200);
  };
  /** What the provider was asked for since `place`; the tests run one order at a time. */
  const paidBack = (): number =>
    provider.refunds.slice(asked).reduce((total, refund) => total + refund.amountMinor, 0);
  const CANCELLED = { cancelled: 1, rows: 1, held: 0, onHand: 5, fulfilment: "cancelled" };
  const UNTOUCHED = { cancelled: 0, rows: 0, requests: 0, held: 2, onHand: 5 };

  it("does all of it: order, fulfilment, stock, refund and who did it", async () => {
    const order = await place();
    expect((await cancel(order, { note: "no stock" })).body).toMatchObject({
      refund: { state: "refunded", amountMinor: TOTAL },
    });
    expect(await factsOf(order)).toEqual({ ...CANCELLED, requests: 1 });
    expect(paidBack()).toBe(TOTAL);
    expect(
      await prisma.orderCancellation.findFirst({ where: { tenantId, orderId: order.orderId } }),
    ).toMatchObject({ reason: "customer", note: "no stock", actorId: "staff-admin" });
  });

  it("an error in the last step undoes every step before it, and no money moves", async () => {
    const order = await place();
    vi.spyOn(PrismaOrderCancellationRepository.prototype, "insertIfAbsent").mockRejectedValue(
      new Error("database away"),
    );
    expect(await cancel(order)).toMatchObject({
      status: 503,
      body: { code: "ORDER_CANCEL_UNAVAILABLE" },
    });
    expect(await factsOf(order)).toEqual({ ...UNTOUCHED, fulfilment: "created" });
    expect(paidBack()).toBe(0);
  });

  it("against Mark as shipped: it ships and stays paid, or it is refunded and never ships", async () => {
    const seen = await race(async (after, first) => {
      const order = await place();
      const [answer, shipped] = await Promise.all([
        first(() => cancel(order)),
        after(() =>
          h.send("POST", `/fulfillments/${order.fulfillmentOrderId}/mark-shipped`, { body: {} }),
        ),
      ]);
      const facts = await factsOf(order);
      if (answer.status === 200) {
        expect(shipped.status).toBe(409);
        expect(facts).toEqual({ ...CANCELLED, requests: 1 });
        expect(paidBack()).toBe(TOTAL);
      } else {
        expect(answer.body["code"]).toBe("ORDER_ALREADY_SHIPPED");
        expect(shipped.status).toBe(200);
        expect(facts).toMatchObject({ cancelled: 0, rows: 0, fulfilment: "shipment_dispatched" });
        expect(paidBack()).toBe(0);
      }
      return answer.status === 200;
    });
    expect(seen).toEqual(BOTH);
  }, 60_000);

  it("two people cancel at once: one of them does, and the money goes back once", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const order = await place();
      const answers = await Promise.all([cancel(order), cancel(order)]);
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
      expect(answers.find((answer) => answer.status === 409)?.body["code"]).toBe(
        "ORDER_ALREADY_CANCELLED",
      );
      expect(await factsOf(order)).toEqual({ ...CANCELLED, requests: 1 });
      expect(paidBack()).toBe(TOTAL);
    }
  }, 60_000);

  it("one press sent twice at once: one cancellation and one payment", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const order = await place();
      const attemptId = crypto.randomUUID();
      const answers = await Promise.all([
        cancel(order, { attemptId }),
        cancel(order, { attemptId }),
      ]);
      expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
      expect(await factsOf(order)).toEqual({ ...CANCELLED, requests: 1 });
      expect(paidBack()).toBe(TOTAL);
    }
  }, 60_000);

  it("against a refund from the refund page: together never more than was paid", async () => {
    for (let round = 0; round < ROUNDS; round += 1) {
      const order = await place();
      const [answer] = await Promise.all([
        cancel(order),
        h.send("POST", `/orders/${order.orderId}/refunds`, {
          body: {
            attemptId: crypto.randomUUID(),
            amountMinor: 1_500,
            currency: "EGP",
            shippingMinor: 0,
            lines: [],
            notifyCustomer: false,
          },
        }),
      ]);
      expect([200, 409]).toContain(answer.status);
      expect((await factsOf(order)).cancelled).toBe(answer.status === 200 ? 1 : 0);
      const intent = await prisma.refund.findMany({
        where: { tenantId, intentId: order.paymentIntentId, status: "completed" },
      });
      expect(intent.reduce((sum, one) => sum + one.amountMinor, 0)).toBeLessThanOrEqual(TOTAL);
    }
  }, 60_000);

  it("against a carrier label: the label blocks it, or the carrier is never asked", async () => {
    const seen = await race(async (after, first) => {
      const order = await place();
      const made = await shipping.create({
        tenantId,
        fulfillmentRef: order.fulfillmentOrderId,
        packages: [{ reference: "1", itemRefs: [order.productId], weightGrams: 1 }],
      });
      const { shipmentId } = made.body as { readonly shipmentId: string };
      const before = carrier.record.createCalls.length;
      const [answer, label] = await Promise.all([
        first(() => cancel(order)),
        after(() =>
          shipping.createLabel({
            tenantId,
            shipmentId,
            carrier: {
              carrierKey: "bosta",
              reference: order.orderId.slice(0, 8),
              recipient: { name: "Name", phone: "01000000000" },
              address: { line1: "1 Main", city: "Cairo", province: "EG-C", country: "EG" },
              codAmountMinor: 0,
              currency: "EGP",
              itemsCount: 2,
              description: "Toy",
              packageImages: [],
            },
          }),
        ),
      ]);
      const labels = carrier.record.createCalls.length - before;
      if (answer.status === 200) {
        expect({ labels, label: label.status }).toEqual({ labels: 0, label: 409 });
      } else {
        expect(answer.body["code"]).toBe("CARRIER_LABEL_ACTIVE");
        expect({ labels, label: label.status }).toEqual({ labels: 1, label: 200 });
        expect(paidBack()).toBe(0);
      }
      return answer.status === 200;
    });
    expect(seen).toEqual(BOTH);
  }, 60_000);

  it("against the payment being recorded: it is never cancelled as unpaid once paid", async () => {
    const seen = await race(async (after, first) => {
      const order = await place(true);
      await capture(order);
      const [answer, paid] = await Promise.all([
        first(() => cancel(order, NONE)),
        // Refused, or beaten to the order's row: either way the order does not become paid.
        after(() =>
          h.admin.orders
            .markOrderPaid(adminStaff, {
              tenantId,
              orderId: order.orderId,
              paymentRef: order.paymentIntentId,
            })
            .catch(() => ({ status: 409 })),
        ),
      ]);
      const facts = await factsOf(order);
      if (answer.status === 200) {
        expect(paid.status).not.toBe(200);
        expect(facts.cancelled).toBe(1);
      } else {
        expect(answer.body["code"]).toBe("REFUND_AMOUNT_CHANGED");
        expect(paid.status).toBe(200);
        expect(facts).toMatchObject({ cancelled: 0, held: 2 });
      }
      return answer.status === 200;
    });
    expect(seen).toEqual(BOTH);
  }, 60_000);

  it("against the payment's own event: whichever is first, the money is on the order and can go back once", async () => {
    const orders: OrderController = inner(h.admin.orders, "orders");
    /** What the worker's `PaymentCapturedConsumer` does, with its retry when it was beaten to the order's row. */
    const told = async (order: Placed): Promise<number> => {
      for (let attempt = 1; ; attempt += 1) {
        try {
          const answer = await orders.markPaid({
            tenantId,
            orderId: order.orderId,
            paymentRef: order.paymentIntentId,
            moneyWasTaken: true,
          });
          return answer.status;
        } catch (error) {
          if (attempt === 5) throw error;
        }
      }
    };
    const seen = await race(async (after, first) => {
      const order = await place(true);
      await capture(order);
      const [answer, event] = await Promise.all([
        first(() => cancel(order, NONE)),
        after(() => told(order)),
      ]);
      expect(event).toBe(200);
      expect(await told(order)).toBe(answer.status === 200 ? 200 : 409); // a repeat of the event

      const page = await h.send("GET", `/orders/${order.orderId}`);
      expect(page.body).toMatchObject({ paymentStatus: "paid", canRefund: true });
      if (answer.status !== 200) {
        expect(answer.body["code"]).toBe("REFUND_AMOUNT_CHANGED");
        expect(page.body["status"]).toBe("payment_received");
        return false;
      }
      expect(page.body).toMatchObject({ status: "cancelled", refundableBalanceMinor: TOTAL });
      expect(await factsOf(order)).toMatchObject({ rows: 1, held: 0, fulfilment: "cancelled" });
      const refund = await h.send("POST", `/orders/${order.orderId}/refunds`, {
        body: {
          attemptId: crypto.randomUUID(),
          amountMinor: TOTAL,
          currency: "EGP",
          shippingMinor: 0,
          lines: [],
          notifyCustomer: false,
        },
      });
      expect(refund.status).toBe(200);
      expect(paidBack()).toBe(TOTAL);
      expect((await h.send("GET", `/orders/${order.orderId}`)).body).toMatchObject({
        paymentStatus: "refunded",
        canRefund: false,
      });
      return true;
    });
    expect(seen).toEqual(BOTH);
  }, 60_000);
});
