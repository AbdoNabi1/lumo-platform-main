import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as InventoryModule from "@platform/inventory";
import type { InventoryController, InventoryItem, WiredInventory } from "@platform/inventory";
import { logger } from "@platform/utils";
import { adminStaff, HARNESS_TENANT } from "./testing/orders-harness";
import {
  refundHttpHarness,
  SECOND,
  type HttpAnswer,
  type RefundHttpHarness,
} from "./testing/refund-http-harness";

/** The REAL `wireInventory`, remembered so the test can do the worker's part: take a shipped parcel off the count. */
const wiring = vi.hoisted(() => ({ inventory: undefined as unknown as WiredInventory }));
vi.mock("@platform/inventory", async (importOriginal) => {
  const actual = await importOriginal<typeof InventoryModule>();
  return {
    ...actual,
    wireInventory: (deps: Parameters<typeof actual.wireInventory>[0]) => {
      wiring.inventory = actual.wireInventory(deps);
      return wiring.inventory;
    },
  };
});

/**
 * Wave 3b-2b-2: refunding units the customer has, with the box "Restock items", over the real HTTP pipeline. The
 * order: 3 toys at 10.00, 2 of them shipped from Cairo.
 */

const A = "aaaaaaaa-0000-4000-8000-00000000000a";
const PRODUCT = "00000000-0000-4000-8000-000000000c01";
const VARIANT = "00000000-0000-4000-8000-000000000d01";

let h: RefundHttpHarness;
let orderId: string;
let paymentIntentId: string;
let lineId: string;
let warehouseId: string;
let stock: InventoryController;
let countShipment: () => Promise<void>;

const page = async () => {
  const { body } = await h.send("GET", `/orders/${orderId}/refund-context`);
  return (body["lines"] as readonly Record<string, unknown>[])[0] ?? {};
};
const shelf = async () => {
  const rows = await stock.listByProduct({ tenantId: HARNESS_TENANT, productId: PRODUCT });
  const [row] = rows.body as readonly InventoryItem[];
  if (row === undefined) throw new Error("no stock row");
  const { onHand, reserved } = row.stockLevel;
  return { itemId: row.id.toString(), onHand, reserved };
};
const press = (line: Record<string, unknown> = {}): Promise<HttpAnswer> =>
  h.send("POST", `/orders/${orderId}/refunds`, {
    body: {
      attemptId: A,
      amountMinor: 1_000,
      currency: "EGP",
      shippingMinor: 0,
      lines: [{ orderItemId: lineId, from: "fulfilled", quantity: 1, ...line }],
      notifyCustomer: true,
    },
  });
const refundsOnOrder = async () =>
  (await h.send("GET", `/orders/${orderId}`)).body["refunds"] as readonly {
    readonly detail?: { readonly lines: readonly Record<string, unknown>[] };
  }[];

beforeEach(async () => {
  expect.hasAssertions();
  for (const level of ["info", "warn", "error"] as const) {
    vi.spyOn(logger, level).mockImplementation(() => undefined);
  }
  h = await refundHttpHarness();
  ({ orderId, paymentIntentId } = await h.paidOrder("stripe", {
    quantity: 3,
    item: { productId: PRODUCT, variantRef: VARIANT },
  }));
  stock = (h.admin.inventory as unknown as { readonly inventory: InventoryController }).inventory;
  const registered = await h.admin.inventory.registerWarehouse(adminStaff, {
    tenantId: HARNESS_TENANT,
    name: "Cairo",
    code: "CAI",
  });
  ({ warehouseId } = registered.body as { readonly warehouseId: string });
  const row = {
    tenantId: HARNESS_TENANT,
    productId: PRODUCT,
    variantId: VARIANT,
    warehouseId,
  };
  await stock.receive({ ...row, quantity: 10 });
  await stock.reserve({ ...row, quantity: 3, reference: orderId });
  lineId = String((await page())["orderItemId"]);
  const created = await h.admin.fulfillment.create(adminStaff, {
    tenantId: HARNESS_TENANT,
    orderRef: orderId,
    items: [{ productRef: PRODUCT, variantRef: VARIANT, quantity: 2, orderItemRef: lineId }],
  });
  const { fulfillmentOrderId } = created.body as { readonly fulfillmentOrderId: string };
  const shipped = await h.send("POST", `/fulfillments/${fulfillmentOrderId}/mark-shipped`, {
    body: {},
  });
  expect(shipped.status).toBe(200);
  countShipment = async () => {
    const counted = await wiring.inventory.commitFulfillmentStock.execute({
      tenantId: HARNESS_TENANT,
      orderRef: orderId,
      fulfillmentOrderId,
      lines: [{ lineRef: lineId, productId: PRODUCT, variantId: VARIANT, quantity: 2 }],
    });
    expect(counted.ok).toBe(true);
    expect(await shelf()).toMatchObject({ onHand: 8, reserved: 1 });
  };
});
afterEach(async () => {
  await h.close();
  vi.restoreAllMocks();
});

it("a parcel that just left: its units can be refunded, but go back only once its stock is counted", async () => {
  expect(await page()).toMatchObject({
    fulfilled: 2,
    restock: { state: "pending", candidates: [] },
  });
  const { itemId } = await shelf();
  expect(await press({ restockItemId: itemId })).toMatchObject({
    status: 409,
    body: { code: "REFUND_RESTOCK_UNAVAILABLE", lines: [{ restock: { state: "pending" } }] },
  });
  expect(h.provider.refunds).toEqual([]);
  await countShipment();
  expect((await press({ restockItemId: itemId })).status).toBe(200);
  expect((await shelf()).onHand).toBe(9);
});

describe("refunding units the customer sends back", () => {
  beforeEach(() => countShipment());

  it("the page names the place they go back to; the paid refund puts them there, once", async () => {
    const itemId = (await shelf()).itemId;
    expect(await page()).toMatchObject({
      fulfilled: 2,
      restock: { state: "ready", candidates: [{ itemId, warehouseName: "Cairo", remaining: 2 }] },
    });
    const answer = await press({ restockItemId: itemId });
    expect(answer.status).toBe(200);
    expect(await shelf()).toMatchObject({ onHand: 9, reserved: 1 });
    expect(await press({ restockItemId: itemId })).toEqual(answer);
    expect((await shelf()).onHand).toBe(9);
    expect(h.provider.refunds).toHaveLength(1);

    const [refund] = await refundsOnOrder();
    expect(refund?.detail?.lines).toEqual([
      {
        orderItemId: lineId,
        from: "fulfilled",
        quantity: 1,
        restocked: { quantity: 1, warehouseName: "Cairo" },
      },
    ]);
    expect(await page()).toMatchObject({ restock: { candidates: [{ remaining: 1 }] } });
  });

  it("without the box no stock moves, and the order says nothing about it", async () => {
    expect((await press()).status).toBe(200);
    expect((await shelf()).onHand).toBe(8);
    const [refund] = await refundsOnOrder();
    expect(refund?.detail?.lines[0]).not.toHaveProperty("restocked");
  });

  it("the same attempt with another choice is refused", async () => {
    await press();
    expect(await press({ restockItemId: (await shelf()).itemId })).toMatchObject({
      status: 409,
      body: { code: "REFUND_ATTEMPT_MISMATCH" },
    });
  });

  it("a place that cannot take them: refused before any money moves, with what can", async () => {
    const answer = await press({ restockItemId: A });
    expect(answer).toMatchObject({
      status: 409,
      body: {
        code: "REFUND_RESTOCK_UNAVAILABLE",
        lines: [{ orderItemId: lineId, restock: { state: "ready" } }],
      },
    });
    expect(h.provider.refunds).toEqual([]);
    expect((await press()).status).toBe(200);
  });

  it("an unconfirmed refund moves no stock until it is known to be paid", async () => {
    const itemId = (await shelf()).itemId;
    h.provider.onRefund = () => {
      throw new Error("socket hang up");
    };
    expect((await press({ restockItemId: itemId })).status).toBe(202);
    expect((await shelf()).onHand).toBe(8);
    h.advance(11 * 60 * SECOND);
    const read = await h.send("GET", `/orders/${orderId}`);
    const { refundId } = read.body["unconfirmedRefund"] as { readonly refundId: string };
    const settled = await h.send(
      "POST",
      `/payment-intents/${paymentIntentId}/refunds/${refundId}/settlement`,
      { body: { outcome: "paid", note: "seen in the provider's dashboard" } },
    );
    expect(settled.status).toBe(200);
    // at once: the settlement tells the order, whose next page must already say it
    expect((await shelf()).onHand).toBe(9);
    expect((await refundsOnOrder())[0]?.detail?.lines[0]).toMatchObject({
      restocked: { quantity: 1 },
    });
    expect((await press({ restockItemId: itemId })).status).toBe(200);
    expect((await shelf()).onHand).toBe(9);
  });

  it.each([{ restockItemId: "shelf" }, { restock: true }])(
    "a malformed line is a 422: %j",
    async (bad) => {
      expect((await press(bad)).status).toBe(422);
      expect(h.provider.refunds).toEqual([]);
    },
  );
});
