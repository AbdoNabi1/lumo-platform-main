import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProductController } from "@platform/catalog";
import type { Database } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import {
  PrismaFulfillmentOrderRepository,
  type FulfillmentController,
} from "@platform/fulfillment";
import type { InventoryController } from "@platform/inventory";
import { PrismaOrderEditRepository } from "@platform/orders";
import { PrismaPaymentIntentRepository } from "@platform/payments";
import { InMemoryCarrierCredentialVault, type ShippingController } from "@platform/shipping";
import { fakeRegistration } from "@platform/shipping/testing";
import { logger } from "@platform/utils";
import { adminStaff } from "./testing/orders-harness";
import {
  refundHttpHarness,
  type HttpAnswer,
  type RefundHttpHarness,
  type SentRequest,
} from "./testing/refund-http-harness";
import { controllerDriver, seedSingleVariantProduct } from "./testing/seed-catalog";

/**
 * Wave 3b-4a: an order edited while someone else labels, cancels, collects, edits or buys, on a real PostgreSQL and
 * through the real routes. The in-memory graph has no locks and no rollback; this proves both. Gated on
 * `DATABASE_URL_TEST` (a throwaway database). An order: 2 units at 10.00, to be paid in cash.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
/**
 * How long the other side waits, in ms; below zero, the edit waits instead. The two ends make each side finish first at
 * least once on any machine, the middle makes them meet.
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
/** The edit (`first`) against the other side (`after`), once per head start; answers which outcomes were seen. */
async function race(
  round: (after: Delayed, first: Delayed) => Promise<boolean>,
): Promise<ReadonlySet<boolean>> {
  const seen = new Set<boolean>();
  for (const ms of HEAD_START) seen.add(await round(delayed(ms), delayed(-ms)));
  return seen;
}
const BOTH = new Set([true, false]);
const UNIT = 1_000;
const TOTAL = 2 * UNIT;
/** A shop of this run's own: the other suites write the harness shop's settings at the same time. */
const tenantId = `shop-edit-${crypto.randomUUID().slice(0, 8)}`;

const inner = <T>(facade: unknown, name: string): T => (facade as Record<string, T>)[name] as T;

describe.runIf(Boolean(databaseUrl))("editing an order on a real database", () => {
  let prisma: Database;
  let h: RefundHttpHarness;
  let stock: InventoryController;
  let fulfillment: FulfillmentController;
  let shipping: ShippingController;
  let products: ProductController;
  let warehouseId: string;
  const carrier = fakeRegistration();
  const send = (method: "GET" | "POST", path: string, sent: SentRequest = {}) =>
    h.send(method, path, { tenant: tenantId, ...sent });

  beforeAll(async () => {
    prisma = createTestPrismaClient(databaseUrl);
    for (const level of ["info", "warn", "error"] as const) {
      vi.spyOn(logger, level).mockImplementation(() => undefined);
    }
    h = await refundHttpHarness(undefined, {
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
    products = h.admin.publicReads.products;
    const methods = await h.payments.updateMerchantPaymentSettings({
      tenantId,
      enabledMethods: ["cod"],
    });
    expect(methods.status).toBe(200);
    // One location for the whole file: the hold goes to the one with most of the product.
    const registered = await h.admin.inventory.registerWarehouse(adminStaff, {
      tenantId,
      name: "Cairo",
      code: `E${crypto.randomUUID().slice(0, 6)}`,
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

  interface Product {
    readonly productId: string;
    readonly variantId: string;
  }
  async function product(onHand: number): Promise<Product> {
    const made = await seedSingleVariantProduct(
      controllerDriver(products, tenantId),
      `edit-${crypto.randomUUID()}`,
      UNIT,
      "EGP",
    );
    const seeded = { productId: made.productId, variantId: made.variantId };
    const received = await stock.receive({ tenantId, ...seeded, warehouseId, quantity: onHand });
    expect(received.status).toBe(200);
    return seeded;
  }

  interface Placed extends Product {
    readonly orderId: string;
    readonly paymentIntentId: string;
    readonly lineId: string;
    readonly fulfillmentOrderId: string;
  }
  /** A checkout order of two units whose cash is still to be collected. */
  async function cashOrder({ productId, variantId }: Product) {
    const address = { line1: "1 Main St", city: "Cairo", postalCode: "11511", country: "EG" };
    const item = { productId, variantRef: variantId, sku: "sku", variantTitle: null, name: "Toy" };
    const created = await h.orders.createFromCheckout({
      tenantId,
      checkoutRef: crypto.randomUUID(),
      customerRef: "customer-1",
      currency: "EGP",
      items: [{ ...item, unitPriceAmountMinor: UNIT, quantity: 2 }],
      billingAddress: address,
      shippingAddress: address,
      totals: {
        subtotalMinor: TOTAL,
        taxMinor: 0,
        shippingMinor: 0,
        discountMinor: 0,
        totalMinor: TOTAL,
      },
    });
    const { orderId } = created.body as { readonly orderId: string };
    const opened = await h.payments.createIntentLifecycle({
      tenantId,
      orderRef: orderId,
      provider: "cod",
      amountMinor: TOTAL,
      currency: "EGP",
      allowStaffRecorded: false,
    });
    const { paymentIntentId } = opened.body as { readonly paymentIntentId: string };
    const linked = await h.orders.recordCheckoutPayment({
      tenantId,
      orderId,
      paymentRef: paymentIntentId,
    });
    expect(linked.status).toBe(200);
    return { orderId, paymentIntentId };
  }

  /** Two units, held in stock, on one fulfilment that has not shipped. */
  async function place(onHand = 5): Promise<Placed> {
    const bought = await product(onHand);
    const { productId, variantId } = bought;
    const { orderId, paymentIntentId } = await cashOrder(bought);
    const reserved = await stock.reserve({
      tenantId,
      ...bought,
      warehouseId,
      quantity: 2,
      reference: orderId,
    });
    expect(reserved.status).toBe(201);
    const line = await prisma.orderItem.findFirstOrThrow({ where: { tenantId, orderId } });
    const created = await fulfillment.create({
      tenantId,
      orderRef: orderId,
      items: [{ productRef: productId, variantRef: variantId, quantity: 2, orderItemRef: line.id }],
    });
    expect(created.status).toBe(201);
    const { fulfillmentOrderId } = created.body as { readonly fulfillmentOrderId: string };
    return { ...bought, orderId, paymentIntentId, lineId: line.id, fulfillmentOrderId };
  }

  interface Changes {
    readonly lines?: readonly { readonly orderItemId: string; readonly quantity: number }[];
    readonly add?: readonly (Product & { readonly quantity: number })[];
    readonly shippingMinor?: number;
    readonly discount?: { readonly valueType: "percentage"; readonly value: number };
  }
  const units = (order: Placed, quantity: number): Changes => ({
    lines: [{ orderItemId: order.lineId, quantity }],
  });
  /** Previews the change now and answers the save of exactly that preview, not yet sent. */
  async function prepared(order: Placed, changes: Changes) {
    const body = { lines: [], add: [], ...changes };
    const preview = await send("POST", `/orders/${order.orderId}/edits/preview`, { body });
    expect(preview.status).toBe(200);
    const seen = preview.body as {
      readonly orderVersion: number;
      readonly after: { readonly totalMinor: number };
    };
    const attemptId = crypto.randomUUID();
    return (): Promise<HttpAnswer> =>
      send("POST", `/orders/${order.orderId}/edits`, {
        body: {
          ...body,
          attemptId,
          orderVersion: seen.orderVersion,
          expectedTotalMinor: seen.after.totalMinor,
          reason: "phoned",
        },
      });
  }

  const heldOf = async (orderId: string, { productId }: Product): Promise<number> => {
    const held = await prisma.reservation.aggregate({
      where: { tenantId, reference: orderId, item: { productRef: productId } },
      _sum: { quantity: true },
    });
    return held._sum.quantity ?? 0;
  };
  const factsOf = async (order: Placed) => {
    const { orderId, fulfillmentOrderId, paymentIntentId } = order;
    const row = await prisma.order.findUniqueOrThrow({ where: { id: orderId } });
    const lines = await prisma.orderItem.findMany({ where: { tenantId, orderId } });
    const held = await prisma.reservation.aggregate({
      where: { tenantId, reference: orderId },
      _sum: { quantity: true },
    });
    const intent = await prisma.paymentIntent.findUniqueOrThrow({ where: { id: paymentIntentId } });
    const work = await prisma.fulfillmentOrder.findUniqueOrThrow({
      where: { id: fulfillmentOrderId },
    });
    return {
      total: (row.totals as { readonly totalMinor: number }).totalMinor,
      version: row.version,
      lines: lines.reduce((sum, line) => sum + line.quantity, 0),
      held: held._sum.quantity ?? 0,
      amount: intent.amountMinor,
      payment: intent.status,
      fulfilment: work.status,
      edits: await prisma.orderEdit.count({ where: { tenantId, orderId } }),
    };
  };
  /** After every race: the cash asked is the order's total, and what is held is what the lines say. */
  const consistent = async (order: Placed) => {
    const facts = await factsOf(order);
    expect(facts.amount).toBe(facts.total);
    expect(facts.held).toBe(facts.lines);
    return facts;
  };
  const UNTOUCHED = {
    total: TOTAL,
    lines: 2,
    held: 2,
    amount: TOTAL,
    payment: "created",
    fulfilment: "created",
    edits: 0,
  };

  it("all of it lands: order, lines, stock, cash, fulfilment and who did it", async () => {
    const order = await place();
    const extra = await product(5);
    const changes = { ...units(order, 1), add: [{ ...extra, quantity: 3 }], shippingMinor: 500 };
    const save = await prepared(order, changes);
    expect((await save()).status).toBe(200);
    const total = 4 * UNIT + 500;
    expect(await consistent(order)).toMatchObject({
      total,
      amount: total,
      lines: 4,
      held: 4,
      fulfilment: "cancelled",
      payment: "created",
      edits: 1,
    });
    expect([await heldOf(order.orderId, order), await heldOf(order.orderId, extra)]).toEqual([
      1, 3,
    ]);
    const rows = await prisma.orderItem.findMany({
      where: { tenantId, orderId: order.orderId },
      orderBy: { quantity: "asc" },
    });
    expect(rows.map((row) => [row.productRef, row.quantity])).toEqual([
      [order.productId, 1],
      [extra.productId, 3],
    ]);
    expect(
      await prisma.orderEdit.findFirst({ where: { tenantId, orderId: order.orderId } }),
    ).toMatchObject({ actorId: "staff-admin", reason: "phoned" });
    expect((await save()).status).toBe(200);
    expect((await factsOf(order)).edits).toBe(1);
  });

  it("a custom discount: the marker survives the database, older records read, the carrier and the cash ask for it", async () => {
    const order = await place();
    const TEN = { valueType: "percentage", value: 10 } as const;
    expect((await (await prepared(order, { discount: TEN }))()).status).toBe(200);
    const storedTotals = async () =>
      (await prisma.order.findUniqueOrThrow({ where: { id: order.orderId } }))
        .totals as unknown as {
        readonly discounts: readonly Record<string, unknown>[];
      };
    expect((await storedTotals()).discounts).toEqual([
      {
        title: "Custom discount",
        discountClass: "order",
        amountMinor: 200,
        custom: { ...TEN, reason: null, lines: { [order.lineId]: 200 } },
      },
    ]);
    const page = async () => (await send("GET", `/orders/${order.orderId}`)).body;
    const given = { ...TEN, reason: null, amountMinor: 200 };
    expect(await page()).toMatchObject({
      edit: { allowed: true, customDiscount: given },
      edits: [{ customDiscountFrom: null, customDiscountTo: given }],
    });

    // A record written before this wave has no `customDiscount` key: it still reads, as no discount.
    const older = { orderId: order.orderId, tenantId };
    const [row] = await prisma.orderEdit.findMany({ where: older });
    const without = (snapshot: unknown) => {
      const { customDiscount: _key, ...rest } = snapshot as Record<string, unknown>;
      return rest as Record<string, never>;
    };
    await prisma.orderEdit.updateMany({
      where: older,
      data: { before: without(row?.before), after: without(row?.after) },
    });
    const [entry] = (await page())["edits"] as Record<string, unknown>[];
    expect(entry).toMatchObject({ afterTotalMinor: 1_800 });
    expect(entry).not.toHaveProperty("customDiscountTo");

    // A second edit works the percentage out again on the new quantity.
    expect((await (await prepared(order, units(order, 3)))()).status).toBe(200);
    expect(await consistent(order)).toMatchObject({ total: 2_700, amount: 2_700, held: 3 });
    expect(await page()).toMatchObject({ edit: { customDiscount: { amountMinor: 300 } } });

    const shipped = await send("POST", `/orders/${order.orderId}/carrier-shipments`, {
      body: { carrierKey: "bosta" },
    });
    expect(shipped.status).toBe(200);
    expect(carrier.record.createCalls.at(-1)?.request.codAmountMinor).toBe(2_700);
    const collect = (collectedAmountMinor: number) =>
      send("POST", `/payment-intents/${order.paymentIntentId}/cod-collection`, {
        body: { collectedAmountMinor, currency: "EGP" },
        headers: { "idempotency-key": crypto.randomUUID() },
      });
    expect((await collect(3_000)).status).not.toBe(200);
    expect((await collect(2_700)).status).toBe(200);
    expect(
      (
        await h.admin.orders.markOrderPaid(adminStaff, {
          tenantId,
          orderId: order.orderId,
          paymentRef: order.paymentIntentId,
        })
      ).status,
    ).toBe(200);
    // The refund suggestion: the line at its price less its whole discount.
    const context = (await send("GET", `/orders/${order.orderId}/refund-context`)).body;
    expect(context).toMatchObject({ refundableMinor: 2_700, lines: [{ netMinor: 2_700 }] });
  }, 60_000);

  it("not enough stock, found after the fulfilments were cancelled, rolls all of it back", async () => {
    const order = await place();
    const extra = await product(5);
    const save = await prepared(order, { ...units(order, 1), add: [{ ...extra, quantity: 5 }] });
    const taken = await stock.reserve({
      tenantId,
      ...extra,
      warehouseId,
      quantity: 1,
      reference: crypto.randomUUID(),
    });
    expect(taken.status).toBe(201);
    const before = await factsOf(order);
    expect(await save()).toMatchObject({
      status: 409,
      body: {
        code: "ORDER_EDIT_OUT_OF_STOCK",
        shortages: [{ productId: extra.productId, requested: 5, available: 4 }],
      },
    });
    expect(await factsOf(order)).toEqual(before);
    expect(before).toMatchObject(UNTOUCHED);
    expect(await heldOf(order.orderId, extra)).toBe(0);
  });

  it("an error in the last step undoes every step before it", async () => {
    const order = await place();
    const save = await prepared(order, units(order, 1));
    const before = await factsOf(order);
    vi.spyOn(PrismaOrderEditRepository.prototype, "insertIfAbsent").mockRejectedValue(
      new Error("database away"),
    );
    expect(await save()).toMatchObject({ status: 503, body: { code: "ORDER_EDIT_UNAVAILABLE" } });
    expect(await factsOf(order)).toEqual(before);
    expect(before).toMatchObject(UNTOUCHED);
  });

  it("one press sent twice at once: one edit, and the same answer to both", async () => {
    for (let round = 0; round < 4; round += 1) {
      const order = await place();
      const save = await prepared(order, units(order, 3));
      const [one, two] = await Promise.all([save(), save()]);
      expect(one.status).toBe(200);
      expect(two).toEqual(one);
      expect(await consistent(order)).toMatchObject({ total: 3 * UNIT, edits: 1 });
    }
  }, 60_000);

  it("against a carrier label: the label blocks it, or the carrier is never told the old sum", async () => {
    const seen = await race(async (after, first) => {
      const order = await place();
      const made = await shipping.create({
        tenantId,
        fulfillmentRef: order.fulfillmentOrderId,
        packages: [{ reference: "1", itemRefs: [order.productId], weightGrams: 1 }],
      });
      const { shipmentId } = made.body as { readonly shipmentId: string };
      const save = await prepared(order, units(order, 1));
      const before = carrier.record.createCalls.length;
      const [answer, label] = await Promise.all([
        first(save),
        after(() =>
          shipping.createLabel({
            tenantId,
            shipmentId,
            carrier: {
              carrierKey: "bosta",
              reference: order.orderId.slice(0, 8),
              recipient: { name: "Name", phone: "01000000000" },
              address: { line1: "1 Main", city: "Cairo", province: "EG-C", country: "EG" },
              codAmountMinor: TOTAL,
              currency: "EGP",
              itemsCount: 2,
              description: "Toy",
              packageImages: [],
            },
          }),
        ),
      ]);
      const asked = carrier.record.createCalls.slice(before).map((c) => c.request.codAmountMinor);
      const facts = await consistent(order);
      if (answer.status === 200) {
        expect(label).toMatchObject({ status: 409, body: { code: "ORDER_CHANGED" } });
        expect(asked).toEqual([]);
        expect(facts.total).toBe(UNIT);
      } else {
        expect(answer.body).toMatchObject({ code: "ORDER_NOT_EDITABLE", blockedBy: "label" });
        expect(label.status).toBe(200);
        expect(asked).toEqual([facts.total]);
        expect(facts.edits).toBe(0);
      }
      return answer.status === 200;
    });
    expect(seen).toEqual(BOTH);
  }, 120_000);

  it("against a cancellation: it is cancelled, with nothing held, whichever was first", async () => {
    const seen = await race(async (after, first) => {
      const order = await place();
      const save = await prepared(order, units(order, 3));
      const [answer, cancelled] = await Promise.all([
        first(save),
        after(() =>
          send("POST", `/orders/${order.orderId}/cancel`, {
            body: {
              attemptId: crypto.randomUUID(),
              reason: "customer",
              notifyCustomer: false,
              refund: "none",
            },
          }),
        ),
      ]);
      expect(cancelled.status).toBe(200);
      const facts = await factsOf(order);
      expect(facts).toMatchObject({ held: 0, payment: "cancelled", fulfilment: "cancelled" });
      expect(facts.amount).toBe(facts.total);
      if (answer.status !== 200) {
        expect(answer.body).toMatchObject({ code: "ORDER_NOT_EDITABLE", blockedBy: "closed" });
        expect(facts).toMatchObject({ total: TOTAL, edits: 0 });
      } else {
        expect(facts).toMatchObject({ total: 3 * UNIT, edits: 1 });
      }
      return answer.status === 200;
    });
    expect(seen).toEqual(BOTH);
  }, 120_000);

  it("against the cash being confirmed: never collected at a sum the order no longer has", async () => {
    const seen = await race(async (after, first) => {
      const order = await place();
      const save = await prepared(order, units(order, 1));
      const [answer, collected] = await Promise.all([
        first(save),
        // Refused, or beaten to the payment's row: either way the old sum is not collected.
        after(() =>
          send("POST", `/payment-intents/${order.paymentIntentId}/cod-collection`, {
            body: { collectedAmountMinor: TOTAL, currency: "EGP" },
            headers: { "idempotency-key": crypto.randomUUID() },
          }).catch(() => ({ status: 409 })),
        ),
      ]);
      const facts = await consistent(order);
      if (answer.status === 200) {
        // Refused by the payment, not lost on the way to it.
        expect([200, 404]).not.toContain(collected.status);
        expect(facts).toMatchObject({ total: UNIT, payment: "created", edits: 1 });
      } else {
        expect(answer.body).toMatchObject({ code: "ORDER_NOT_EDITABLE", blockedBy: "payment" });
        expect(collected.status).toBe(200);
        expect(facts).toMatchObject({ total: TOTAL, payment: "captured", edits: 0 });
      }
      return answer.status === 200;
    });
    expect(seen).toEqual(BOTH);
  }, 120_000);

  const confirmCash = (order: Placed) =>
    send("POST", `/payment-intents/${order.paymentIntentId}/cod-collection`, {
      body: { collectedAmountMinor: TOTAL, currency: "EGP" },
      headers: { "idempotency-key": crypto.randomUUID() },
    }).catch(() => ({ status: 409 }));
  /** One unit less and the fee raised by its price: the order's total stays. */
  const sameTotal = (order: Placed): Changes => ({ ...units(order, 1), shippingMinor: UNIT });
  const paymentOf = async ({ paymentIntentId }: Placed) =>
    (await prisma.paymentIntent.findUniqueOrThrow({ where: { id: paymentIntentId } })).status;

  it("keeping the total, with the cash confirmed in the middle of the edit: the edit is refused", async () => {
    const order = await place();
    const save = await prepared(order, sameTotal(order));
    let confirming: Promise<{ readonly status: number }> | undefined;
    const stopWork = PrismaFulfillmentOrderRepository.prototype.save;
    // The edit has read the payment and not written it: hold it here until the confirmation got through.
    vi.spyOn(PrismaFulfillmentOrderRepository.prototype, "save").mockImplementationOnce(
      async function (this: PrismaFulfillmentOrderRepository, ...args) {
        confirming = confirmCash(order);
        await vi.waitFor(async () => expect(await paymentOf(order)).not.toBe("created"), 3_000);
        return stopWork.apply(this, args);
      },
    );

    const answer = await save();

    expect((await confirming)?.status).toBe(200);
    expect(answer).toMatchObject({
      status: 409,
      body: { code: "ORDER_NOT_EDITABLE", blockedBy: "payment" },
    });
    expect(await consistent(order)).toMatchObject({ ...UNTOUCHED, payment: "captured" });
  }, 30_000);

  it("keeping the total, saved in the middle of a cash confirmation: the confirmation is refused", async () => {
    const order = await place();
    const save = await prepared(order, sameTotal(order));
    let saved: HttpAnswer | undefined;
    const write = PrismaPaymentIntentRepository.prototype.save;
    // The confirmation has read the payment and not written it.
    vi.spyOn(PrismaPaymentIntentRepository.prototype, "save").mockImplementationOnce(
      async function (this: PrismaPaymentIntentRepository, ...args) {
        saved = await save();
        return write.apply(this, args);
      },
    );

    const collected = await confirmCash(order);

    expect(saved?.status).toBe(200);
    expect([200, 404]).not.toContain(collected.status);
    expect(await consistent(order)).toMatchObject({
      total: TOTAL,
      lines: 1,
      held: 1,
      payment: "created",
      edits: 1,
    });
  }, 30_000);

  it("against a second edit: one is saved and the other is told that the order changed", async () => {
    const seen = await race(async (after, first) => {
      const order = await place();
      const lower = await prepared(order, units(order, 1));
      const higher = await prepared(order, units(order, 4));
      const [one, two] = await Promise.all([first(lower), after(higher)]);
      expect([one.status, two.status].sort()).toEqual([200, 409]);
      const loser = one.status === 200 ? two : one;
      expect(loser.body["code"]).toBe("ORDER_EDIT_CHANGED");
      expect(await consistent(order)).toMatchObject({
        total: one.status === 200 ? UNIT : 4 * UNIT,
        edits: 1,
      });
      return one.status === 200;
    });
    expect(seen).toEqual(BOTH);
  }, 120_000);

  it("against another order taking the last unit: exactly one of them gets it", async () => {
    const seen = await race(async (after, first) => {
      const order = await place(3);
      const save = await prepared(order, units(order, 3));
      const other = crypto.randomUUID();
      const [answer, taken] = await Promise.all([
        first(save),
        after(() =>
          stock
            .reserve({
              tenantId,
              productId: order.productId,
              variantId: order.variantId,
              warehouseId,
              quantity: 1,
              reference: other,
            })
            .catch(() => ({ status: 409 })),
        ),
      ]);
      const facts = await consistent(order);
      const item = await prisma.inventoryItem.findFirstOrThrow({
        where: { tenantId, productRef: order.productId },
      });
      expect(item.reserved).toBe(3);
      if (answer.status === 200) {
        expect(taken.status).not.toBe(201);
        expect(facts).toMatchObject({ total: 3 * UNIT, held: 3 });
      } else {
        expect(answer.body["code"]).toBe("ORDER_EDIT_OUT_OF_STOCK");
        expect(taken.status).toBe(201);
        expect(facts).toMatchObject(UNTOUCHED);
      }
      return answer.status === 200;
    });
    expect(seen).toEqual(BOTH);
  }, 120_000);
});
