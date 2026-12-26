import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProductController } from "@platform/catalog";
import type { FulfillmentController, FulfillmentOrder } from "@platform/fulfillment";
import type { InventoryController, InventoryItem } from "@platform/inventory";
import {
  InMemoryOrderEditRepository,
  type Order,
  type OrderRefundRequestRepository,
} from "@platform/orders";
import { InMemoryCarrierCredentialVault, type ShippingController } from "@platform/shipping";
import { fakeRegistration } from "@platform/shipping/testing";
import { logger } from "@platform/utils";
import { CheckoutTaxCalculationAdapter } from "../infrastructure/cross-context/checkout-shipping-tax.adapters";
import {
  adminStaff,
  HARNESS_TENANT,
  recordTestRefund,
  returnRequestRepositoryOf,
} from "./testing/orders-harness";
import {
  OTHER_TENANT,
  refundHttpHarness,
  type HttpAnswer,
  type RefundHttpHarness,
  type SentRequest,
} from "./testing/refund-http-harness";
import { controllerDriver, seedCatalogProduct } from "./testing/seed-catalog";

/**
 * Wave 3b-4a: staff edit an unpaid cash order, over the real HTTP pipeline and the real contexts (in memory). The
 * in-memory stores have no locks and keep no rollback outside stock; `order-edit.integration.test.ts` proves both.
 * Prices: tee 500.00, mug 300.00, cap 20.00, in EGP.
 */

const tenantId = HARNESS_TENANT;
const TEE = 50_000;
const MUG = 30_000;
const CAP = 2_000;
const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const B = "bbbbbbbb-0000-4000-8000-00000000000b";
const NOWHERE = "00000000-0000-4000-8000-0000000000ff";

type Name = "tee" | "mug" | "cap";
interface Seeded {
  readonly productId: string;
  readonly variantId: string;
}

let h: RefundHttpHarness;
let carrier: ReturnType<typeof fakeRegistration>;
/** What the carrier answers next; empty queues answer success. */
let script: { create: ({ fail: "unavailable"; timedOut: true } | never)[] };
let products: ProductController;
let stock: InventoryController;
let fulfillment: FulfillmentController;
let shipping: ShippingController;
let warehouseId: string;
let catalog: Record<Name, Seeded>;

const inner = <T>(facade: unknown, name: string): T => (facade as Record<string, T>)[name] as T;
const PRICE: Record<Name, number> = { tee: TEE, mug: MUG, cap: CAP };

beforeEach(async () => {
  expect.hasAssertions();
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(() => undefined);
  }
  script = { create: [] };
  carrier = fakeRegistration({ script });
  h = await refundHttpHarness(undefined, {
    partialFulfillmentEnabled: true,
    notifications: { notify: () => Promise.resolve() },
    carrierRegistrations: [carrier.registration],
    carrierCredentialVault: new InMemoryCarrierCredentialVault(),
  });
  products = h.admin.publicReads.products;
  stock = inner(h.admin.inventory, "inventory");
  fulfillment = inner(h.admin.fulfillment, "fulfillment");
  shipping = inner(h.admin.shipping, "shipping");
  const registered = await h.admin.inventory.registerWarehouse(adminStaff, {
    tenantId,
    name: "Cairo",
    code: "CAI",
  });
  ({ warehouseId } = registered.body as { readonly warehouseId: string });
  catalog = { tee: await seed("tee"), mug: await seed("mug"), cap: await seed("cap") };
  const connected = await shipping.updateCarrierSettings({
    tenantId,
    carrierKey: "bosta",
    enabled: true,
    credentials: { apiKey: "key" },
  });
  expect(connected.status).toBe(200);
});
afterEach(async () => {
  await h.close();
  vi.restoreAllMocks();
});

async function seed(
  name: Name,
  { onHand = 10, currency = "EGP", price = PRICE[name], sku = name as string } = {},
): Promise<Seeded> {
  const made = await seedCatalogProduct(controllerDriver(products, tenantId), {
    sku,
    name,
    currency,
    variants: [{ sku: `${sku}-1`, priceAmountMinor: price }],
  });
  const seeded = { productId: made.productId, variantId: made.variantId };
  if (onHand > 0) {
    expect(
      (await stock.receive({ tenantId, ...seeded, warehouseId, quantity: onHand })).status,
    ).toBe(200);
  }
  return seeded;
}

const change = async (seeded: Seeded, over: Record<string, unknown>): Promise<void> => {
  const answer = await products.updateVariant({
    tenantId,
    ...seeded,
    sku: "changed-1",
    priceAmountMinor: TEE,
    currency: "EGP",
    ...over,
  });
  expect(answer.status).toBe(200);
};

interface Line {
  readonly name: Name | Seeded;
  readonly quantity: number;
  readonly discountMinor?: number;
  readonly variantTitle?: string;
  readonly sku?: string;
  /** An old line that does not name its variant. */
  readonly legacy?: boolean;
}
interface Placed {
  readonly orderId: string;
  readonly paymentIntentId: string;
  readonly lines: readonly string[];
  readonly total: number;
}

const seededOf = (name: Name | Seeded): Seeded => (typeof name === "string" ? catalog[name] : name);

/** A cash-on-delivery checkout order: its payment is open and, unless told otherwise, its units are held. */
async function place(
  items: readonly Line[] = [{ name: "tee", quantity: 2 }],
  { shippingMinor = 0, hold = true, provider = "cod" as "cod" | "stripe" } = {},
): Promise<Placed> {
  const priceOf = (line: Line) => (typeof line.name === "string" ? PRICE[line.name] : TEE);
  const subtotalMinor = items.reduce((sum, line) => sum + priceOf(line) * line.quantity, 0);
  const discountMinor = items.reduce((sum, line) => sum + (line.discountMinor ?? 0), 0);
  const total = subtotalMinor - discountMinor + shippingMinor;
  const address = {
    name: "Mona",
    phone: "01000000000",
    line1: "1 Main St",
    city: "Cairo",
    province: "EG-C",
    postalCode: "11511",
    country: "EG",
  };
  const created = await h.orders.createFromCheckout({
    tenantId,
    checkoutRef: crypto.randomUUID(),
    customerRef: "customer-1",
    currency: "EGP",
    items: items.map((line) => {
      const { productId, variantId } = seededOf(line.name);
      return {
        productId,
        ...(line.legacy
          ? {}
          : {
              variantRef: variantId,
              sku: line.sku ?? "sku",
              variantTitle: line.variantTitle ?? null,
            }),
        name: typeof line.name === "string" ? line.name : "other",
        unitPriceAmountMinor: priceOf(line),
        quantity: line.quantity,
        discountMinor: line.discountMinor ?? 0,
      };
    }),
    billingAddress: address,
    shippingAddress: address,
    totals: {
      subtotalMinor,
      discountMinor,
      taxMinor: 0,
      shippingMinor,
      totalMinor: total,
      ...(discountMinor === 0
        ? {}
        : {
            discounts: [{ title: "Ten off", discountClass: "order", amountMinor: discountMinor }],
          }),
    },
  });
  const { orderId } = created.body as { readonly orderId: string };
  const opened = await h.payments.createIntentLifecycle({
    tenantId,
    orderRef: orderId,
    provider,
    amountMinor: total,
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
  if (hold) {
    for (const line of items) {
      const row = { tenantId, ...seededOf(line.name), warehouseId };
      expect(
        (await stock.reserve({ ...row, quantity: line.quantity, reference: orderId })).status,
      ).toBe(201);
    }
  }
  const order = await read(orderId);
  return { orderId, paymentIntentId, total, lines: order.items.map((item) => item.id.toString()) };
}

const read = async (orderId: string): Promise<Order> =>
  (await h.orders.getOrder({ tenantId, orderId })).body as Order;
const page = async (orderId: string, sent: SentRequest = {}) =>
  (await h.send("GET", `/orders/${orderId}`, sent)).body;

/** Units held for the order of one product, over every row. */
const held = async (orderId: string, name: Name | Seeded): Promise<number> => {
  const rows = await stock.listByProduct({ tenantId, productId: seededOf(name).productId });
  return (rows.body as readonly InventoryItem[])
    .flatMap((row) => row.reservations)
    .filter((reservation) => reservation.reference === orderId)
    .reduce((sum, reservation) => sum + reservation.quantity.value, 0);
};
const amountOf = async ({ paymentIntentId }: Placed): Promise<number> =>
  (await h.intentOf(paymentIntentId)).amount.amountMinor;

interface Changes {
  readonly lines?: readonly { readonly orderItemId: string; readonly quantity: number }[];
  readonly add?: readonly (Seeded & { readonly quantity: number })[];
  readonly shippingMinor?: number;
  readonly discount?: {
    readonly valueType: "fixed" | "percentage";
    readonly value: number;
    readonly reason?: string | null;
  } | null;
}
const set = (order: Placed, at: number, quantity: number) => ({
  orderItemId: order.lines[at] ?? "",
  quantity,
});
const add = (name: Name | Seeded, quantity = 1) => ({ ...seededOf(name), quantity });
const body = (changes: Changes) => ({ lines: [], add: [], ...changes });

const preview = (order: Placed, changes: Changes, sent: SentRequest = {}): Promise<HttpAnswer> =>
  h.send("POST", `/orders/${order.orderId}/edits/preview`, { body: body(changes), ...sent });

interface Previewed {
  readonly orderVersion: number;
  readonly after: { readonly totalMinor: number } & Record<string, unknown>;
  readonly lines: readonly Record<string, unknown>[];
  readonly stopsFulfilment: boolean;
  readonly shortages: readonly unknown[];
}
const previewed = async (order: Placed, changes: Changes): Promise<Previewed> => {
  const answer = await preview(order, changes);
  expect(answer).toMatchObject({ status: 200 });
  return answer.body as unknown as Previewed;
};

const save = (
  order: Placed,
  changes: Changes,
  seen: Pick<Previewed, "orderVersion" | "after">,
  over: Record<string, unknown> = {},
  sent: SentRequest = {},
): Promise<HttpAnswer> =>
  h.send("POST", `/orders/${order.orderId}/edits`, {
    ...sent,
    body: {
      ...body(changes),
      attemptId: A,
      orderVersion: seen.orderVersion,
      expectedTotalMinor: seen.after.totalMinor,
      ...over,
    },
  });
const edit = async (order: Placed, changes: Changes, over: Record<string, unknown> = {}) => {
  const answer = await save(order, changes, await previewed(order, changes), over);
  expect(answer).toMatchObject({ status: 200 });
  return answer;
};

/** What a preview says, worked out from the order as it is stored. */
const asStored = async (orderId: string) => {
  const order = await read(orderId);
  const totals = order.totals;
  return {
    lines: order.items.map((item) => ({
      productId: item.snapshot.productId,
      quantity: item.quantity,
      unitPriceMinor: item.snapshot.unitPrice.amountMinor,
      discountMinor: item.discountMinor,
    })),
    totals: {
      subtotalMinor: totals?.subtotalMinor,
      discountMinor: totals?.discountMinor,
      shippingMinor: totals?.shippingMinor,
      shippingDiscountMinor: totals?.shippingDiscountMinor,
      taxMinor: totals?.taxMinor,
      taxIncluded: totals?.taxIncluded,
      totalMinor: totals?.totalMinor,
    },
  };
};

const fulfil = async (
  order: Placed,
  name: Name,
  quantity: number,
  to?: "picking" | "shipped",
): Promise<string> => {
  const { productId, variantId } = catalog[name];
  const at = (await read(order.orderId)).items.find(
    (item) => item.snapshot.productId === productId,
  );
  const created = await fulfillment.create({
    tenantId,
    orderRef: order.orderId,
    items: [
      {
        productRef: productId,
        variantRef: variantId,
        quantity,
        orderItemRef: at?.id.toString() ?? "",
      },
    ],
  });
  const { fulfillmentOrderId } = created.body as { readonly fulfillmentOrderId: string };
  if (to === "picking") {
    for (const toStatus of ["reservation_requested", "confirmed", "picking_started"] as const) {
      expect((await fulfillment.advance({ tenantId, fulfillmentOrderId, toStatus })).status).toBe(
        200,
      );
    }
  }
  if (to === "shipped") {
    const shipped = await h.send("POST", `/fulfillments/${fulfillmentOrderId}/mark-shipped`, {
      body: {},
    });
    expect(shipped.status).toBe(200);
  }
  return fulfillmentOrderId;
};
const fulfilmentsOf = async (orderId: string) =>
  (await fulfillment.listByOrder({ tenantId, orderRef: orderId }))
    .body as readonly FulfillmentOrder[];

const ship = (order: Placed) =>
  h.send("POST", `/orders/${order.orderId}/carrier-shipments`, { body: { carrierKey: "bosta" } });
const asked = () => carrier.record.createCalls.map((call) => call.request);

const collect = (order: Placed, amountMinor: number) =>
  h.send("POST", `/payment-intents/${order.paymentIntentId}/cod-collection`, {
    body: { collectedAmountMinor: amountMinor, currency: "EGP" },
    headers: { "idempotency-key": crypto.randomUUID() },
  });

const TWO = [
  { name: "tee", quantity: 2, discountMinor: 10_000 },
  { name: "mug", quantity: 1 },
] as const;

describe("what a save does", () => {
  it("raise, lower, remove, add and a new fee at once: the preview and the save agree to the last unit", async () => {
    const order = await place([...TWO, { name: "cap", quantity: 1 }], { shippingMinor: 5_000 });
    const extra = await seed("cap", { sku: "cap-red" });
    const changes: Changes = {
      lines: [set(order, 0, 1), set(order, 1, 0), set(order, 2, 4)],
      add: [add(extra, 3)],
      shippingMinor: 7_000,
    };
    const before = await asStored(order.orderId);
    const version = (await read(order.orderId)).version;

    const seen = await previewed(order, changes);
    // Tee 500.00 less 50.00, four caps and three red ones, shipping 70.00.
    expect(seen).toMatchObject({
      orderVersion: version,
      currency: "EGP",
      before: before.totals,
      after: {
        subtotalMinor: 64_000,
        discountMinor: 5_000,
        shippingMinor: 7_000,
        totalMinor: 66_000,
      },
      differenceMinor: 66_000 - order.total,
      stopsFulfilment: false,
      shortages: [],
    });
    expect(seen.lines).toMatchObject([
      { orderItemId: order.lines[0], quantity: 1, discountMinor: 5_000, unitPriceMinor: TEE },
      { orderItemId: order.lines[2], quantity: 4, discountMinor: 0 },
      { orderItemId: null, ...extra, name: "cap", quantity: 3, unitPriceMinor: CAP },
    ]);
    // A preview stores nothing.
    expect(await asStored(order.orderId)).toEqual(before);
    expect((await read(order.orderId)).version).toBe(version);
    expect(await amountOf(order)).toBe(order.total);
    expect(await held(order.orderId, "tee")).toBe(2);

    expect(await save(order, changes, seen)).toEqual({
      status: 200,
      body: {
        orderId: order.orderId,
        attemptId: A,
        currency: "EGP",
        beforeTotalMinor: order.total,
        afterTotalMinor: 66_000,
        differenceMinor: 66_000 - order.total,
        at: expect.any(String) as string,
      },
    });
    const stored = await asStored(order.orderId);
    expect(stored.totals).toEqual(seen.after);
    expect(stored.lines).toMatchObject(
      seen.lines.map(({ productId, quantity, unitPriceMinor, discountMinor }) => ({
        productId,
        quantity,
        unitPriceMinor,
        discountMinor,
      })),
    );
    expect(await amountOf(order)).toBe(66_000);
    expect([
      await held(order.orderId, "tee"),
      await held(order.orderId, "mug"),
      await held(order.orderId, "cap"),
      await held(order.orderId, extra),
    ]).toEqual([1, 0, 4, 3]);
  });

  it.each([
    [1, 5_000, 45_000],
    [2, 10_000, 90_000],
    [4, 10_000, 190_000],
  ])("tee 2 x 500.00 with 100.00 off at %i units keeps %i off", async (quantity, off, total) => {
    const order = await place([TWO[0]]);
    if (quantity === 2) {
      expect((await preview(order, { lines: [set(order, 0, 2)] })).body["code"]).toBe(
        "NOTHING_CHANGED",
      );
      return;
    }
    await edit(order, { lines: [set(order, 0, quantity)] });
    expect((await asStored(order.orderId)).totals).toMatchObject({
      discountMinor: off,
      totalMinor: total,
    });
    expect((await read(order.orderId)).totals?.discounts).toMatchObject([{ amountMinor: off }]);
    expect(await held(order.orderId, "tee")).toBe(quantity);
    expect(await amountOf(order)).toBe(total);
  });

  it("works the tax out again under the shop's settings, on the new lines and fee", async () => {
    const region = { countryCode: "EG", rateBasisPoints: 1_000, provinces: [] };
    expect((await h.admin.taxes.upsertRegion(adminStaff, { tenantId, ...region })).status).toBe(
      200,
    );
    const order = await place([TWO[0]]);
    await edit(order, { lines: [set(order, 0, 1)] });
    const { totals } = await asStored(order.orderId);
    expect(totals.taxMinor).toBeGreaterThan(0);
    expect(totals.totalMinor).toBe(45_000 + (totals.taxIncluded ? 0 : (totals.taxMinor ?? 0)));
    expect(await amountOf(order)).toBe(totals.totalMinor);
  });

  it("a tax that cannot be worked out is 503, never no tax", async () => {
    const order = await place();
    const changes = { lines: [set(order, 0, 1)] };
    const seen = await previewed(order, changes);
    vi.spyOn(CheckoutTaxCalculationAdapter.prototype, "calculate").mockRejectedValue(
      new Error("finance away"),
    );
    const refused = { status: 503, body: { code: "ORDER_EDIT_UNAVAILABLE" } };
    expect(await preview(order, changes)).toMatchObject(refused);
    expect(await save(order, changes, seen)).toMatchObject(refused);
    expect(await amountOf(order)).toBe(order.total);
  });

  it("open work is cancelled, and the preview said so", async () => {
    const order = await place();
    await fulfil(order, "tee", 2, "picking");
    const changes = { lines: [set(order, 0, 1)] };
    const seen = await previewed(order, changes);
    expect(seen.stopsFulfilment).toBe(true);
    expect((await fulfilmentsOf(order.orderId)).map((one) => one.status.value)).toEqual([
      "picking_started",
    ]);
    expect((await save(order, changes, seen)).status).toBe(200);
    expect((await fulfilmentsOf(order.orderId)).map((one) => one.status.value)).toEqual([
      "cancelled",
    ]);
  });

  it("a change that keeps the total still writes the payment, at the same sum", async () => {
    const order = await place();
    const before = (await h.intentOf(order.paymentIntentId)).version;
    const changes = { lines: [set(order, 0, 1)], shippingMinor: TEE };
    await edit(order, changes);
    expect(await amountOf(order)).toBe(order.total);
    // The write is what a cash confirmation in the middle of the edit runs into.
    expect((await h.intentOf(order.paymentIntentId)).version).toBe(before + 1);
    expect((await asStored(order.orderId)).totals).toMatchObject({ shippingMinor: TEE });
  });

  it("an untracked variant holds nothing", async () => {
    await change(catalog.cap, { priceAmountMinor: CAP, tracksInventory: false });
    const order = await place([{ name: "tee", quantity: 1 }]);
    await edit(order, { add: [add("cap", 500)] });
    expect(await held(order.orderId, "cap")).toBe(0);
    expect(await amountOf(order)).toBe(TEE + 500 * CAP);
  });

  it("keep selling: holds what there is, and names no shortage", async () => {
    await change(catalog.cap, { priceAmountMinor: CAP, inventoryPolicy: "continue" });
    const order = await place([{ name: "tee", quantity: 1 }]);
    const seen = await previewed(order, { add: [add("cap", 25)] });
    expect(seen.shortages).toEqual([]);
    expect((await save(order, { add: [add("cap", 25)] }, seen)).status).toBe(200);
    expect(await held(order.orderId, "cap")).toBe(10);
  });

  it("a shared row of old stock keeps the units of the line that stays", async () => {
    const shirt = await seed("tee", { sku: "shirt", onHand: 0 });
    const added = await products.addVariant({
      tenantId,
      productId: shirt.productId,
      sku: "shirt-2",
      priceAmountMinor: TEE,
      currency: "EGP",
    });
    const second = {
      productId: shirt.productId,
      variantId: (added.body as { readonly variantId: string }).variantId,
    };
    const row = { tenantId, productId: shirt.productId, warehouseId };
    expect((await stock.receive({ ...row, quantity: 10 })).status).toBe(200);
    const order = await place(
      [
        { name: shirt, quantity: 3 },
        { name: second, quantity: 1 },
      ],
      { hold: false },
    );
    expect((await stock.reserve({ ...row, quantity: 4, reference: order.orderId })).status).toBe(
      201,
    );
    await edit(order, { lines: [set(order, 0, 1), set(order, 1, 3)] });
    expect(await held(order.orderId, shirt)).toBe(4);
  });

  it("an old line without a variant is raised on the product's only variant", async () => {
    const order = await place([{ name: "tee", quantity: 1, legacy: true }]);
    await edit(order, { lines: [set(order, 0, 3)] });
    expect(await held(order.orderId, "tee")).toBe(3);
    expect(await amountOf(order)).toBe(3 * TEE);
  });

  it("a deleted product can be lowered, not raised", async () => {
    const order = await place([...TWO]);
    expect((await products.delete({ tenantId, productId: catalog.tee.productId })).status).toBe(
      200,
    );
    expect(await preview(order, { lines: [set(order, 0, 3)] })).toMatchObject({
      status: 422,
      body: { code: "PRODUCT_UNAVAILABLE" },
    });
    await edit(order, { lines: [set(order, 0, 1)] });
    expect(await held(order.orderId, "tee")).toBe(1);
  });
});

describe("not enough stock", () => {
  it("the preview names the line; the save refuses with the same list (the in-memory stores keep no rollback: Postgres proves that)", async () => {
    const order = await place();
    const changes = { lines: [set(order, 0, 1)], add: [add("cap", 11), add("mug", 1)] };
    const seen = await previewed(order, changes);
    const short = [
      { ...catalog.cap, name: "cap", variantTitle: null, requested: 11, available: 10 },
    ];
    expect(seen.shortages).toEqual(short);
    expect(await save(order, changes, seen)).toMatchObject({
      status: 409,
      body: { code: "ORDER_EDIT_OUT_OF_STOCK", shortages: short },
    });
    expect(await held(order.orderId, "cap")).toBe(0);
    expect(await held(order.orderId, "mug")).toBe(0);
    expect(await amountOf(order)).toBe(order.total);
    expect((await asStored(order.orderId)).totals.totalMinor).toBe(order.total);
    expect((await page(order.orderId))["edits"]).toEqual([]);
  });
});

describe("why an order cannot be edited", () => {
  const blocked = async (order: Placed, blockedBy: string) => {
    const refused = { status: 409, body: { code: "ORDER_NOT_EDITABLE", blockedBy } };
    const changes = { lines: [set(order, 0, 1)] };
    expect(await preview(order, changes)).toMatchObject(refused);
    const { version } = await read(order.orderId);
    const seen = { orderVersion: version, after: { totalMinor: TEE } };
    expect(await save(order, changes, seen)).toMatchObject(refused);
    expect((await page(order.orderId))["edit"]).toEqual({ allowed: false, blockedBy });
  };

  it("closed: it was cancelled", async () => {
    const order = await place();
    await h.orders.advance({ tenantId, orderId: order.orderId, toStatus: "cancelled" });
    await blocked(order, "closed");
  });

  it("payment: the cash was collected", async () => {
    const order = await place();
    expect((await collect(order, order.total)).status).toBe(200);
    await blocked(order, "payment");
  });

  it("payment: it is paid online", async () => {
    await blocked(await place(undefined, { provider: "stripe" }), "payment");
  });

  it("shipped", async () => {
    const order = await place();
    await fulfil(order, "tee", 1, "shipped");
    await blocked(order, "shipped");
  });

  it("label: a carrier has one", async () => {
    const order = await place();
    expect((await ship(order)).status).toBe(200);
    await blocked(order, "label");
  });

  it("records: a refund is recorded on it", async () => {
    const order = await place();
    await recordTestRefund(h.admin, order.orderId, 100);
    await blocked(order, "records");
  });

  it("records: a refund was asked for", async () => {
    const order = await place();
    const requests = inner<{ stored: OrderRefundRequestRepository }>(
      h.admin.orderRefundPage,
      "deps",
    ).stored;
    const inserted = await requests.insertIfAbsent(
      {
        id: B,
        orderId: order.orderId,
        refundKey: `${order.orderId}:asked`,
        state: "open",
        amountMinor: 100,
        shippingMinor: 0,
        currency: "EGP",
        reason: null,
        notifyCustomer: false,
        actorId: "staff-admin",
        createdAt: new Date(0),
        settledAt: null,
        lines: [],
      },
      tenantId,
      undefined,
    );
    expect(inserted).toBe(true);
    await blocked(order, "records");
  });

  it.each([
    [
      "a return",
      () =>
        vi
          .spyOn(returnRequestRepositoryOf(h.admin), "listByOrderTolerant")
          .mockResolvedValue({ returns: [{} as never], unreadable: [] }),
    ],
    [
      "a return that cannot be read",
      () =>
        vi
          .spyOn(returnRequestRepositoryOf(h.admin), "listByOrderTolerant")
          .mockResolvedValue({ returns: [], unreadable: [{} as never] }),
    ],
  ])("records: %s", async (_name, arrange) => {
    const order = await place();
    arrange();
    await blocked(order, "records");
  });
});

describe("what is refused as asked", () => {
  const refused = async (order: Placed, changes: Changes, code: string) => {
    expect(await preview(order, changes)).toMatchObject({ status: 422, body: { code } });
    const seen = { orderVersion: (await read(order.orderId)).version, after: { totalMinor: 1 } };
    expect(await save(order, changes, seen)).toMatchObject({ status: 422, body: { code } });
  };

  it("each reason has its own code", async () => {
    const order = await place([...TWO]);
    await refused(order, { lines: [{ orderItemId: NOWHERE, quantity: 1 }] }, "UNKNOWN_LINE");
    await refused(order, { lines: [set(order, 0, 1), set(order, 0, 2)] }, "DUPLICATE_LINE");
    await refused(order, { add: [add("tee")] }, "VARIANT_ALREADY_ON_ORDER");
    await refused(order, { lines: [set(order, 0, 0), set(order, 1, 0)] }, "EMPTY_ORDER");
    await refused(order, { lines: [set(order, 1, 1)] }, "NOTHING_CHANGED");
    await refused(order, { shippingMinor: 0 }, "NOTHING_CHANGED");
    await refused(
      order,
      { lines: [set(order, 0, 1)], shippingMinor: 2_147_483_647 },
      "TOTAL_OUT_OF_RANGE",
    );
    const dollars = await seed("cap", { sku: "usd-cap", currency: "USD" });
    await refused(order, { add: [add(dollars)] }, "CURRENCY_MISMATCH");
  });

  it("a product that cannot be sold is not added", async () => {
    const order = await place();
    const answer = await preview(order, {
      add: [{ productId: NOWHERE, variantId: NOWHERE, quantity: 1 }],
    });
    expect(answer.status).toBe(422);
    expect(answer.body["message"]).toContain("Unable to resolve a price");
  });

  it("an order that would cost nothing is refused", async () => {
    const order = await place([
      { name: "tee", quantity: 1 },
      { name: "mug", quantity: 1 },
    ]);
    await change(catalog.cap, { priceAmountMinor: 0 });
    await refused(
      order,
      { lines: [set(order, 0, 0), set(order, 1, 0)], add: [add("cap")] },
      "TOTAL_OUT_OF_RANGE",
    );
  });

  it("more than 100 lines", async () => {
    const order = await place(
      Array.from({ length: 100 }, () => ({ name: "tee" as const, quantity: 1, legacy: true })),
      { hold: false },
    );
    await refused(order, { add: [add("mug")] }, "TOO_MANY_LINES");
  });

  it.each([
    ["no change", {}],
    ["an id that is no uuid", { lines: [{ orderItemId: "1", quantity: 1 }] }],
    ["a quantity below nothing", { lines: [{ orderItemId: NOWHERE, quantity: -1 }] }],
    [
      "an added line of nothing",
      { add: [{ productId: NOWHERE, variantId: NOWHERE, quantity: 0 }] },
    ],
    ["a quantity above 9999", { lines: [{ orderItemId: NOWHERE, quantity: 10_000 }] }],
    ["a fraction of a fee", { shippingMinor: 1.5 }],
    ["a fee below nothing", { shippingMinor: -1 }],
    ["a fee above the column", { shippingMinor: 2_147_483_648 }],
    [
      "more than 100 changes",
      { lines: Array.from({ length: 101 }, () => ({ orderItemId: NOWHERE, quantity: 1 })) },
    ],
    ["a price of the client's", { shippingMinor: 1, unitPriceMinor: 1 }],
  ])("the request schema refuses %s", async (_name, changes) => {
    const order = await place();
    const answer = await preview(order, changes as Changes);
    expect(answer.status).toBe(422);
    expect(answer.body["code"]).not.toBe("NOTHING_CHANGED");
  });

  it.each([
    ["no attempt id", { attemptId: undefined }],
    ["no version", { orderVersion: undefined }],
    ["a total below nothing", { expectedTotalMinor: -1 }],
    ["a total above the column", { expectedTotalMinor: 2_147_483_648 }],
    ["an empty reason", { reason: "   " }],
    ["a long reason", { reason: "x".repeat(501) }],
    ["another field", { notifyCustomer: true }],
  ])("the save refuses %s", async (_name, over) => {
    const order = await place();
    const changes = { lines: [set(order, 0, 1)] };
    expect((await save(order, changes, await previewed(order, changes), over)).status).toBe(422);
    expect(await amountOf(order)).toBe(order.total);
  });

  it("who may: an operator yes, a viewer no, another shop's order is not found", async () => {
    const order = await place();
    const changes = { lines: [set(order, 0, 1)] };
    const seen = await previewed(order, changes);
    for (const [sent, status] of [
      [{ role: "viewer" }, 403],
      [{ role: null }, 401],
      [{ tenant: OTHER_TENANT }, 404],
    ] as const) {
      expect((await preview(order, changes, sent)).status).toBe(status);
      expect((await save(order, changes, seen, {}, sent)).status).toBe(status);
    }
    expect((await preview(order, changes, { role: "operator" })).status).toBe(200);
    expect((await save(order, changes, seen, {}, { role: "operator" })).status).toBe(200);
  });

  it("neither answer may be cached", async () => {
    const order = await place();
    const routes = await import("./order-edit-routes");
    const built = routes.orderEditRoutes(h.admin);
    for (const route of built) {
      expect(route.idempotent ?? false).toBe(false);
      expect(route.permission).toBe("orders:edit");
      const answer = await route.handle({
        params: { orderId: order.orderId },
        body: {
          ...body({ lines: [set(order, 0, 1)] }),
          attemptId: A,
          orderVersion: 0,
          expectedTotalMinor: 0,
          reason: undefined,
        },
        query: {},
        context: {
          tenantId,
          principal: adminStaff,
          requestId: "r",
          correlationId: "c",
        },
      });
      expect((answer as { headers?: Record<string, string> }).headers).toMatchObject({
        "cache-control": "private, no-store",
      });
    }
    expect(built).toHaveLength(2);
  });
});

describe("what moved since the preview", () => {
  it("another edit of the order: 409 with a fresh preview, and nothing is saved", async () => {
    const order = await place([...TWO]);
    const changes = { lines: [set(order, 0, 1)] };
    const stale = await previewed(order, changes);
    await edit(order, { shippingMinor: 1_000 }, { attemptId: B });
    const answer = await save(order, changes, stale);
    expect(answer).toMatchObject({ status: 409, body: { code: "ORDER_EDIT_CHANGED" } });
    expect(answer.body["preview"]).toEqual((await preview(order, changes)).body);
    expect((await read(order.orderId)).items[0]?.quantity).toBe(2);
  });

  it("another version of the order with the same total is refused too", async () => {
    const order = await place([...TWO]);
    const changes = { lines: [set(order, 0, 1)] };
    const seen = await previewed(order, changes);
    expect(
      await save(order, changes, { ...seen, orderVersion: seen.orderVersion + 1 }),
    ).toMatchObject({
      status: 409,
      body: { code: "ORDER_EDIT_CHANGED", preview: { orderVersion: seen.orderVersion } },
    });
    expect((await read(order.orderId)).items[0]?.quantity).toBe(2);
  });

  it("a line of the preview is gone: 409 without a preview", async () => {
    const order = await place([...TWO]);
    const changes = { lines: [set(order, 1, 2)] };
    const stale = await previewed(order, changes);
    await edit(order, { lines: [set(order, 1, 0)] }, { attemptId: B });
    const answer = await save(order, changes, stale);
    expect(answer).toMatchObject({ status: 409, body: { code: "ORDER_EDIT_CHANGED" } });
    expect(answer.body).not.toHaveProperty("preview");
  });

  it("the catalog price of an added product: 409 with the new total, and nothing is saved", async () => {
    const order = await place();
    const changes = { add: [add("cap", 2)] };
    const seen = await previewed(order, changes);
    await change(catalog.cap, { priceAmountMinor: CAP + 100 });
    expect(await save(order, changes, seen)).toMatchObject({
      status: 409,
      body: {
        code: "ORDER_EDIT_CHANGED",
        preview: { after: { totalMinor: order.total + 2 * (CAP + 100) } },
      },
    });
    expect((await read(order.orderId)).items).toHaveLength(1);
    expect(await amountOf(order)).toBe(order.total);
    expect(await held(order.orderId, "cap")).toBe(0);
  });
});

describe("the same attempt again", () => {
  const changes = (order: Placed): Changes => ({
    lines: [set(order, 0, 1), set(order, 1, 0)],
    add: [add("cap", 2)],
    shippingMinor: 1_000,
  });

  it("answers the stored outcome, also when the order moved on, was edited again and was cancelled", async () => {
    const order = await place([...TWO]);
    const seen = await previewed(order, changes(order));
    const first = await save(order, changes(order), seen, { reason: "phoned" });
    expect(first.status).toBe(200);
    const again = () => save(order, changes(order), seen, { reason: "phoned" });
    expect(await again()).toEqual(first);
    await edit(order, { shippingMinor: 2_000 }, { attemptId: B });
    expect(await again()).toEqual(first);
    await h.orders.advance({ tenantId, orderId: order.orderId, toStatus: "cancelled" });
    expect(await again()).toEqual(first);
    expect((await page(order.orderId))["edits"]).toHaveLength(2);
  });

  it.each([
    ["another quantity", (order: Placed) => ({ lines: [set(order, 0, 2), set(order, 1, 0)] }), {}],
    ["a removed line kept", (order: Placed) => ({ lines: [set(order, 1, 1)] }), {}],
    ["another added quantity", () => ({ add: [add("cap", 3)] }), {}],
    ["an added variant that was not", () => ({ add: [add("mug", 2)] }), {}],
    ["another fee", () => ({ shippingMinor: 999 }), {}],
    ["another reason", () => ({}), { reason: "else" }],
    ["no reason", () => ({}), { reason: undefined }],
    ["another total", () => ({}), { expectedTotalMinor: 1 }],
  ])("with %s is refused", async (_name, other, over) => {
    const order = await place([...TWO]);
    const seen = await previewed(order, changes(order));
    expect((await save(order, changes(order), seen, { reason: "phoned" })).status).toBe(200);
    const answer = await save(order, { ...changes(order), ...other(order) }, seen, {
      reason: "phoned",
      ...over,
    });
    expect(answer).toMatchObject({ status: 409, body: { code: "ORDER_EDIT_MISMATCH" } });
    expect((await page(order.orderId))["edits"]).toHaveLength(1);
  });

  it("of another order is refused", async () => {
    const order = await place();
    const other = await place();
    await edit(order, { lines: [set(order, 0, 1)] });
    const changes = { lines: [set(other, 0, 1)] };
    expect(await save(other, changes, await previewed(other, changes))).toMatchObject({
      status: 409,
      body: { code: "ORDER_EDIT_MISMATCH" },
    });
  });
});

describe("after an edit", () => {
  it("the carrier is asked for the new sum and the new items", async () => {
    const order = await place([...TWO]);
    await edit(order, { lines: [set(order, 0, 1), set(order, 1, 0)], add: [add("cap", 3)] });
    expect((await ship(order)).status).toBe(200);
    expect(asked()).toMatchObject([
      { codAmountMinor: 45_000 + 3 * CAP, itemsCount: 4, description: "tee ×1، cap ×3" },
    ]);
  });

  it("a voided label, an edit and a new label: the carrier gets the sum of each time", async () => {
    const order = await place();
    const first = await ship(order);
    expect(first.status).toBe(200);
    const voided = await h.send("POST", `/shipments/${String(first.body["shipmentId"])}/cancel`, {
      body: {},
    });
    expect(voided.status).toBe(200);
    const changes = { lines: [set(order, 0, 3)] };
    expect((await previewed(order, changes)).stopsFulfilment).toBe(true);
    await edit(order, changes);
    expect((await ship(order)).status).toBe(200);
    expect(asked().map((request) => [request.codAmountMinor, request.itemsCount])).toEqual([
      [2 * TEE, 2],
      [3 * TEE, 3],
    ]);
  });

  it("cancelling it leaves nothing held, also of a removed product", async () => {
    const order = await place([...TWO]);
    await edit(order, { lines: [set(order, 1, 0)], add: [add("cap", 3)] });
    const cancelled = await h.send("POST", `/orders/${order.orderId}/cancel`, {
      body: { attemptId: B, reason: "customer", notifyCustomer: false, refund: "none" },
    });
    expect(cancelled.status).toBe(200);
    expect([
      await held(order.orderId, "tee"),
      await held(order.orderId, "mug"),
      await held(order.orderId, "cap"),
    ]).toEqual([0, 0, 0]);
  });

  it("the old sum cannot be collected, the new one can, and then nothing can be edited", async () => {
    const order = await place();
    await edit(order, { lines: [set(order, 0, 1)] });
    expect((await collect(order, order.total)).status).not.toBe(200);
    expect((await h.intentOf(order.paymentIntentId)).status.value).toBe("created");
    expect((await collect(order, TEE)).status).toBe(200);
    expect(await preview(order, { lines: [set(order, 0, 2)] })).toMatchObject({
      status: 409,
      body: { code: "ORDER_NOT_EDITABLE", blockedBy: "payment" },
    });
  });

  it("the refund page of the edited, then collected order adds up to the new total", async () => {
    const order = await place([...TWO], { shippingMinor: 5_000 });
    await edit(order, {
      lines: [set(order, 0, 1)],
      add: [add("cap", 2)],
      shippingMinor: 3_000,
    });
    const total = 45_000 + MUG + 2 * CAP + 3_000;
    expect((await collect(order, total)).status).toBe(200);
    const paid = await h.admin.orders.markOrderPaid(adminStaff, {
      tenantId,
      orderId: order.orderId,
      paymentRef: order.paymentIntentId,
    });
    expect(paid.status).toBe(200);
    const context = (await h.send("GET", `/orders/${order.orderId}/refund-context`)).body as {
      readonly refundableMinor: number;
      readonly lines: readonly { readonly netMinor: number }[];
      readonly shipping: { readonly paidMinor: number };
    };
    expect(context.refundableMinor).toBe(total);
    expect(context.lines.reduce((sum, line) => sum + line.netMinor, 0)).toBe(total - 3_000);
    expect(context.shipping.paidMinor).toBe(3_000);
  });
});

/** The carrier knows each request by its reference, so one reference never names two parcels of an order. */
describe("the reference a label is asked under", () => {
  const referencesAsked = () => asked().map((request) => request.reference);
  const numberOf = async ({ orderId }: Placed) => (await read(orderId)).orderNumber.value;
  const voidLabel = async (shipped: HttpAnswer) => {
    const voided = await h.send("POST", `/shipments/${String(shipped.body["shipmentId"])}/cancel`, {
      body: {},
    });
    expect(voided.status).toBe(200);
  };
  const shipAndVoid = async (order: Placed) => {
    const shipped = await ship(order);
    expect(shipped.status).toBe(200);
    await voidLabel(shipped);
  };

  it("is new after a voided label, an edit and a new label", async () => {
    const order = await place();
    await shipAndVoid(order);
    await edit(order, { lines: [set(order, 0, 3)] });
    expect((await ship(order)).status).toBe(200);
    const number = await numberOf(order);
    expect(referencesAsked()).toEqual([`${number}-1`, `${number}-r1-1`]);
  });

  it("counts up on the same parcel without an edit, as before", async () => {
    const order = await place();
    await shipAndVoid(order);
    expect((await ship(order)).status).toBe(200);
    const number = await numberOf(order);
    expect(referencesAsked()).toEqual([`${number}-1`, `${number}-2`]);
  });

  it("is new after a cancelled fulfilment and a second shipment, without an edit", async () => {
    const order = await place();
    await shipAndVoid(order);
    const [work] = await fulfilmentsOf(order.orderId);
    // The only cancellations of fulfilment work are the order's own and the edit's; neither leaves the order as it was.
    (work as unknown as { props: { status: unknown } }).props.status = {
      value: "cancelled",
    };
    expect((await ship(order)).status).toBe(200);
    expect(await fulfilmentsOf(order.orderId)).toHaveLength(2);
    const number = await numberOf(order);
    expect(referencesAsked()).toEqual([`${number}-1`, `${number}-r1-1`]);
  });

  it("does not count the parcels of another order or another shop", async () => {
    const other = await place([{ name: "mug", quantity: 1 }]);
    await shipAndVoid(other);
    const order = await place();
    const fulfillmentRef = await fulfil(order, "tee", 2);
    const foreign = await shipping.create({
      tenantId: OTHER_TENANT,
      fulfillmentRef,
      packages: [{ reference: "1", itemRefs: ["p"], weightGrams: 1 }],
    });
    expect(foreign.status).toBe(201);
    expect((await ship(order)).status).toBe(200);
    expect(referencesAsked().at(-1)).toBe(`${await numberOf(order)}-1`);
  });

  it("is the one a retry searches for when the carrier did not answer, and no earlier one", async () => {
    const order = await place();
    await shipAndVoid(order);
    await edit(order, { lines: [set(order, 0, 1)] });
    script.create.push({ fail: "unavailable", timedOut: true });
    expect((await ship(order)).status).toBe(503);
    h.advance(121_000);
    expect((await ship(order)).status).toBe(200);
    const number = await numberOf(order);
    expect(carrier.record.findCalls).toEqual([`${number}-r1-1`]);
    expect(referencesAsked()).toEqual([`${number}-1`, `${number}-r1-1`, `${number}-r1-1`]);
  });
});

describe("what the order page is told", () => {
  it("an unpaid cash order may be edited, and has no edit yet", async () => {
    const order = await place();
    const body = await page(order.orderId);
    expect(body["edit"]).toEqual({
      allowed: true,
      orderVersion: (await read(order.orderId)).version,
      customDiscount: null,
    });
    expect(body["edits"]).toEqual([]);
  });

  it("the page's order version is the preview's, and it moves with an edit", async () => {
    const order = await place();
    const versionOnPage = async () =>
      ((await page(order.orderId))["edit"] as { orderVersion?: number }).orderVersion;
    const changes = { lines: [set(order, 0, 1)] };
    const first = await versionOnPage();
    expect(first).toBe((await previewed(order, changes)).orderVersion);
    await edit(order, changes);
    expect(await versionOnPage()).toBeGreaterThan(first ?? Number.POSITIVE_INFINITY);
  });

  it("someone who may not edit is offered nothing and told no reason", async () => {
    const order = await place(undefined, { provider: "stripe" });
    expect((await page(order.orderId, { role: "viewer" }))["edit"]).toEqual({ allowed: false });
  });

  it("each edit, newest first: who, when, why, and what it changed", async () => {
    const order = await place([...TWO]);
    await edit(order, { lines: [set(order, 0, 3)] }, { reason: "  wants three  " });
    const second = await save(
      order,
      { lines: [set(order, 1, 0)], add: [add("cap", 2)], shippingMinor: 1_000 },
      await previewed(order, {
        lines: [set(order, 1, 0)],
        add: [add("cap", 2)],
        shippingMinor: 1_000,
      }),
      { attemptId: B },
      { role: "operator" },
    );
    expect(second.status).toBe(200);
    const edits = (await page(order.orderId))["edits"];
    expect(edits).toEqual([
      {
        at: "2026-12-01T10:00:00.000Z",
        staffName: "Ahmed",
        reason: null,
        added: [{ name: "cap", variantTitle: null, from: 0, to: 2 }],
        removed: [{ name: "mug", variantTitle: null, from: 1, to: 0 }],
        changed: [],
        shippingFrom: 0,
        shippingTo: 1_000,
        beforeTotalMinor: 170_000,
        afterTotalMinor: 145_000,
      },
      {
        at: "2026-12-01T10:00:00.000Z",
        staffName: null,
        reason: "wants three",
        added: [],
        removed: [],
        changed: [{ name: "tee", variantTitle: null, from: 2, to: 3 }],
        beforeTotalMinor: 120_000,
        afterTotalMinor: 170_000,
      },
    ]);
    expect(JSON.stringify(edits)).not.toContain("staff-op");
  });

  const lastEdit = async (order: Placed) =>
    ((await page(order.orderId))["edits"] as Record<string, unknown>[])[0];
  const cap = { name: "cap", variantTitle: null };

  it("two variants without a title carry their SKU, so that they can be told apart", async () => {
    const order = await place([
      { name: "cap", quantity: 1 },
      { name: "tee", quantity: 1 },
    ]);
    const red = await seed("cap", { sku: "cap-red" });
    await edit(order, { lines: [set(order, 0, 2), set(order, 1, 2)], add: [add(red)] });
    const said = await lastEdit(order);
    expect(said?.["added"]).toEqual([{ ...cap, sku: "cap-red-1", from: 0, to: 1 }]);
    // the tee's name is its own: it carries no SKU
    expect(said?.["changed"]).toEqual([
      { ...cap, sku: "sku", from: 1, to: 2 },
      { name: "tee", variantTitle: null, from: 1, to: 2 },
    ]);
  });

  it("one variant swapped for another: each side of the edit counts", async () => {
    const order = await place([{ name: "cap", quantity: 1 }]);
    const red = await seed("cap", { sku: "cap-red" });
    await edit(order, { lines: [set(order, 0, 0)], add: [add(red)] });
    const said = await lastEdit(order);
    expect(said?.["removed"]).toEqual([{ ...cap, sku: "sku", from: 1, to: 0 }]);
    expect(said?.["added"]).toEqual([{ ...cap, sku: "cap-red-1", from: 0, to: 1 }]);
  });

  it("a line with a variant title, and a line without a SKU, carry none", async () => {
    const [one, two] = [await seed("cap", { sku: "a" }), await seed("cap", { sku: "b" })];
    const titled = await place([
      { name: one, quantity: 1, variantTitle: "Red", sku: "R-1" },
      { name: two, quantity: 1, sku: "B-1" },
    ]);
    await edit(titled, { lines: [set(titled, 0, 2), set(titled, 1, 2)] });
    expect((await lastEdit(titled))?.["changed"]).toEqual([
      { name: "other", variantTitle: "Red", from: 1, to: 2 },
      { name: "other", variantTitle: null, sku: "B-1", from: 1, to: 2 },
    ]);
    const old = await place([
      { name: "tee", quantity: 1, legacy: true },
      { name: "tee", quantity: 1, legacy: true },
    ]);
    await edit(old, { lines: [set(old, 0, 2)] }, { attemptId: B });
    expect((await lastEdit(old))?.["changed"]).toEqual([
      { name: "tee", variantTitle: null, from: 1, to: 2 },
    ]);
  });

  it("the page still opens when this cannot be read: no edit offered, and the list is unknown, not empty", async () => {
    const order = await place();
    vi.spyOn(InMemoryOrderEditRepository.prototype, "listByOrder").mockRejectedValue(
      new Error("database away"),
    );
    const { status, body } = await h.send("GET", `/orders/${order.orderId}`);
    expect(status).toBe(200);
    expect(body["edit"]).toEqual({ allowed: false });
    expect(body["edits"]).toBeNull();
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("order edit"),
      expect.objectContaining({ orderId: order.orderId }),
    );
  });
});

/** Wave 3b-4b: the one discount staff give by hand. Two tees and a mug are 1,300.00; shipping 50.00. */
describe("a custom discount", () => {
  const TEN = { valueType: "percentage", value: 10, reason: null } as const;
  const goods = () =>
    place(
      [
        { name: "tee", quantity: 2 },
        { name: "mug", quantity: 1 },
      ],
      { shippingMinor: 5_000 },
    );
  const given = { ...TEN, amountMinor: 13_000 };
  const pageEdit = async (order: Placed) =>
    (await page(order.orderId))["edit"] as Record<string, unknown>;
  const pageEdits = async (order: Placed) =>
    (await page(order.orderId))["edits"] as Record<string, unknown>[];
  const codeOf = async (answer: Promise<HttpAnswer>) => (await answer).body["code"];

  it("is previewed, saved at the same figures, collected as cash and read back without its marker", async () => {
    const order = await goods();
    const changes: Changes = { discount: TEN };
    const seen = await previewed(order, changes);
    expect(seen).toMatchObject({
      customDiscount: given,
      after: { discountMinor: 13_000, totalMinor: 122_000 },
      differenceMinor: -13_000,
    });
    expect(seen.lines).toMatchObject([{ discountMinor: 10_000 }, { discountMinor: 3_000 }]);
    expect(await pageEdit(order)).toMatchObject({ allowed: true, customDiscount: null });

    expect((await save(order, changes, seen)).status).toBe(200);
    expect((await asStored(order.orderId)).totals).toEqual(seen.after);
    expect((await read(order.orderId)).totals?.discounts[0]?.custom).toBeDefined();
    expect((await page(order.orderId))["totals"]).toMatchObject({
      discounts: [{}],
    });
    expect(
      ((await page(order.orderId))["totals"] as { discounts: unknown }).discounts,
    ).toStrictEqual([
      { title: "Custom discount", code: null, discountClass: "order", amountMinor: 13_000 },
    ]);
    expect((await pageEdit(order))["customDiscount"]).toStrictEqual(given);
    expect(await pageEdits(order)).toMatchObject([
      { customDiscountFrom: null, customDiscountTo: given, changed: [] },
    ]);
    expect(await amountOf(order)).toBe(122_000);
  });

  it("stays through later edits, is named on the timeline only when its terms change, and can be removed", async () => {
    const order = await goods();
    await edit(order, { discount: { ...TEN, reason: "  Loyal  " } });
    const loyal = { ...given, reason: "Loyal" };
    expect((await pageEdit(order))["customDiscount"]).toEqual(loyal);

    await edit(order, { lines: [set(order, 0, 3)] }, { attemptId: B });
    expect((await pageEdit(order))["customDiscount"]).toEqual({ ...loyal, amountMinor: 18_000 });
    expect((await pageEdits(order))[0]).not.toHaveProperty("customDiscountFrom");
    expect((await pageEdits(order))[0]).not.toHaveProperty("customDiscountTo");

    const C = "cccccccc-0000-4000-8000-00000000000c";
    await edit(order, { discount: null }, { attemptId: C });
    expect((await pageEdit(order))["customDiscount"]).toBeNull();
    expect((await pageEdits(order))[0]).toMatchObject({
      customDiscountFrom: { ...loyal, amountMinor: 18_000 },
      customDiscountTo: null,
    });
    expect((await asStored(order.orderId)).totals).toMatchObject({
      discountMinor: 0,
      totalMinor: 185_000,
    });
  });

  it("a change of the value, the type or the reason alone is an edit; asking for what is there is not", async () => {
    const order = await goods();
    expect(await codeOf(preview(order, { discount: null }))).toBe("NOTHING_CHANGED");
    await edit(order, { discount: TEN });
    expect(await codeOf(preview(order, { discount: TEN }))).toBe("NOTHING_CHANGED");
    for (const discount of [
      { ...TEN, value: 11 },
      { ...TEN, reason: "Loyal" },
      { valueType: "fixed", value: 13_000 } as const,
      null,
    ]) {
      expect((await preview(order, { discount })).status).toBe(200);
    }
  });

  it("the tax is asked for on what is left after it", async () => {
    const order = await goods();
    const calculate = vi.spyOn(CheckoutTaxCalculationAdapter.prototype, "calculate");
    await previewed(order, { discount: TEN });
    expect(calculate.mock.lastCall?.[5]).toEqual({ orderMinor: 13_000, shippingMinor: 0 });
  });

  it("100% leaves the shipping fee to pay, and nothing without one", async () => {
    const all = { discount: { valueType: "percentage", value: 100 } } as const;
    expect(await codeOf(preview(await place(), all))).toBe("TOTAL_OUT_OF_RANGE");
    expect(await previewed(await goods(), all)).toMatchObject({ after: { totalMinor: 5_000 } });
  });

  it("an order that changed under the preview is answered with a new one, discount and all", async () => {
    const order = await goods();
    const changes: Changes = { discount: TEN };
    const seen = await previewed(order, changes);
    await edit(order, { shippingMinor: 6_000 }, { attemptId: B });
    expect(await save(order, changes, seen)).toMatchObject({
      status: 409,
      body: {
        code: "ORDER_EDIT_CHANGED",
        preview: { customDiscount: given, after: { totalMinor: 123_000 } },
      },
    });
  });

  it("a repeat of the attempt asks for the stored terms, or it is refused", async () => {
    const order = await goods();
    const changes: Changes = { discount: TEN };
    const seen = await previewed(order, changes);
    const first = await save(order, changes, seen);
    expect(first.status).toBe(200);
    expect(await save(order, changes, seen)).toEqual(first);
    for (const other of [
      { discount: { ...TEN, value: 11 } },
      { discount: { ...TEN, reason: "other" } },
      { discount: { valueType: "fixed", value: 13_000 } as const },
      { discount: null },
      // Without the key it asks for an edit that leaves the discount as it was: the stored one added it.
      { shippingMinor: 5_000 },
    ]) {
      expect(await codeOf(save(order, other, seen))).toBe("ORDER_EDIT_MISMATCH");
    }
  });

  it("a repeat of an edit that left the discount alone is answered, also when it now comes to nothing", async () => {
    const free = await seed("cap", { sku: "gift", price: 0 });
    const order = await goods();
    await edit(order, { discount: TEN });
    const changes: Changes = { lines: [set(order, 0, 3)] };
    const seen = await previewed(order, changes);
    const first = await save(order, changes, seen, { attemptId: B });
    expect(first.status).toBe(200);
    expect(await save(order, changes, seen, { attemptId: B })).toEqual(first);

    // Only a free line and the fee are left, so 10% is no discount at all.
    const C = "cccccccc-0000-4000-8000-00000000000c";
    const dropped: Changes = {
      lines: [set(order, 0, 0), set(order, 1, 0)],
      add: [add(free)],
    };
    const last = await previewed(order, dropped);
    expect(last).toMatchObject({ customDiscount: null, after: { totalMinor: 5_000 } });
    const answered = await save(order, dropped, last, { attemptId: C });
    expect(answered.status).toBe(200);
    expect(await save(order, dropped, last, { attemptId: C })).toEqual(answered);
    expect((await pageEdits(order))[0]).toMatchObject({ customDiscountTo: null });
  });

  it.each([
    ["nothing", { valueType: "fixed", value: 0 }],
    ["above the merchant's limit", { valueType: "fixed", value: 10_000_001 }],
    ["over 100%", { valueType: "percentage", value: 101 }],
    ["a fraction", { valueType: "percentage", value: 1.5 }],
    ["an unknown type", { valueType: "half", value: 1 }],
    ["a blank reason", { valueType: "fixed", value: 1, reason: "   " }],
    ["a long reason", { valueType: "fixed", value: 1, reason: "x".repeat(256) }],
    ["an amount of the client's", { valueType: "fixed", value: 1, amountMinor: 1 }],
    ["not an object", "10%"],
  ])("refuses %s", async (_name, discount) => {
    const order = await goods();
    const changes = { discount } as unknown as Changes;
    expect((await preview(order, changes)).status).toBe(422);
    const seen = await previewed(order, { lines: [set(order, 0, 1)] });
    expect((await save(order, changes, seen)).status).toBe(422);
    expect(await amountOf(order)).toBe(order.total);
  });

  it("counts a reason in characters", async () => {
    const reason = "😀".repeat(255);
    const order = await goods();
    expect(await previewed(order, { discount: { ...TEN, reason } })).toMatchObject({
      customDiscount: { reason },
    });
  });

  it("is not told to someone who may not edit, nor about an order that cannot be", async () => {
    const order = await goods();
    await edit(order, { discount: TEN });
    expect((await page(order.orderId, { role: "viewer" }))["edit"]).toEqual({ allowed: false });
    expect((await collect(order, 122_000)).status).toBe(200);
    expect(await pageEdit(order)).not.toHaveProperty("customDiscount");
  });
});

describe("a failed save", () => {
  it("says the order was not changed, and never logs the reason (in memory the writes before stay)", async () => {
    const order = await place();
    const changes = { lines: [set(order, 0, 1)] };
    const seen = await previewed(order, changes);
    vi.spyOn(InMemoryOrderEditRepository.prototype, "insertIfAbsent").mockRejectedValue(
      new Error("could not store: Mona said so"),
    );
    expect(await save(order, changes, seen, { reason: "Mona said so" })).toEqual({
      status: 503,
      body: {
        code: "ORDER_EDIT_UNAVAILABLE",
        message: "The order was not changed. Try again in a moment.",
      },
    });
    const logged = JSON.stringify(vi.mocked(logger.error).mock.calls);
    expect(logged).toContain(order.orderId);
    expect(logged).not.toContain("Mona");
  });
});
