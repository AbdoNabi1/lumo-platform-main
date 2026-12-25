import { beforeEach, describe, expect, it } from "vitest";
import {
  assertAdjustmentAppend,
  DEFAULT_REASON_BY_KIND,
  isStockAdjustmentKind,
  isStockAdjustmentReason,
  STOCK_ADJUSTMENT_KINDS,
  STOCK_ADJUSTMENT_REASONS,
  STOCK_NOTE_MAX_LENGTH,
  STOCK_QUANTITY_MAX,
  type InventoryAdjustmentAppend,
  type StockAdjustmentKind,
  type StockAdjustmentReason,
} from "./stock-adjustment";
import { fid, TENANT_A } from "../testing/stock-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

describe("stock adjustment vocabulary", () => {
  it("STOCK_ADJUSTMENT_REASONS is exactly the seven reasons in order", () => {
    expect(STOCK_ADJUSTMENT_REASONS).toEqual([
      "correction",
      "count",
      "received",
      "return_restock",
      "damaged",
      "theft_or_loss",
      "promotion_or_donation",
    ]);
  });

  it("DEFAULT_REASON_BY_KIND maps receive→received and adjust/transfer legs→correction", () => {
    expect(DEFAULT_REASON_BY_KIND).toEqual({
      receive: "received",
      adjust: "correction",
      transfer_out: "correction",
      transfer_in: "correction",
      order_shipment: "correction",
      order_return: "return_restock",
      order_refund: "return_restock",
    });
    expect(Object.keys(DEFAULT_REASON_BY_KIND).sort()).toEqual([...STOCK_ADJUSTMENT_KINDS].sort());
  });

  it("isStockAdjustmentReason accepts the seven and rejects 'adjusted', '' and 42", () => {
    for (const reason of STOCK_ADJUSTMENT_REASONS)
      expect(isStockAdjustmentReason(reason)).toBe(true);
    expect(isStockAdjustmentReason("adjusted")).toBe(false);
    expect(isStockAdjustmentReason("")).toBe(false);
    expect(isStockAdjustmentReason(42)).toBe(false);
    expect(isStockAdjustmentKind("transfer_in")).toBe(true);
    expect(isStockAdjustmentKind("transferred_in")).toBe(false);
  });

  it("order_shipment is a kind (stored with the 'correction' reason) but never a staff reason", () => {
    expect(STOCK_ADJUSTMENT_KINDS).toEqual([
      "receive",
      "adjust",
      "transfer_out",
      "transfer_in",
      "order_shipment",
      "order_return",
      "order_refund",
    ]);
    expect(isStockAdjustmentKind("order_shipment")).toBe(true);
    expect(isStockAdjustmentKind("order_return")).toBe(true);
    expect(isStockAdjustmentReason("order_shipment")).toBe(false);
    expect(STOCK_ADJUSTMENT_REASONS).not.toContain("order_shipment");
  });

  it("STOCK_NOTE_MAX_LENGTH is 200 and STOCK_QUANTITY_MAX is 2147483647", () => {
    expect(STOCK_NOTE_MAX_LENGTH).toBe(200);
    expect(STOCK_QUANTITY_MAX).toBe(2_147_483_647);
  });

  it("StockAdjustmentReason is distinct from the movement-kind union (compile-time @ts-expect-error)", () => {
    // The event's movement kind ("adjusted") is not a business reason, and a history kind ("adjust") is not one either.
    // @ts-expect-error "adjusted" is a movement kind, not a StockAdjustmentReason
    const notAReason: StockAdjustmentReason = "adjusted";
    // @ts-expect-error "correction" is a reason, not a StockAdjustmentKind
    const notAKind: StockAdjustmentKind = "correction";
    expect([notAReason, notAKind]).toHaveLength(2);
  });
});

describe("assertAdjustmentAppend", () => {
  const valid: InventoryAdjustmentAppend = {
    id: fid(0x301),
    tenantId: TENANT_A,
    itemId: fid(0x201),
    productRef: fid(1),
    variantRef: fid(0x11),
    warehouseId: fid(0x101),
    kind: "adjust",
    reason: "correction",
    delta: 3,
    onHandAfter: 8,
    reservedAfter: 3,
    actorId: "staff-1",
    note: null,
  };

  it("accepts a consistent entry", () => {
    expect(() => assertAdjustmentAppend(valid, TENANT_A)).not.toThrow();
    expect(() => assertAdjustmentAppend({ ...valid, delta: -3 }, TENANT_A)).not.toThrow();
  });

  it("rejects delta 0, fractions, negative levels, reserved above on-hand, a 201-char note and a tenant mismatch", () => {
    expect(() => assertAdjustmentAppend({ ...valid, delta: 0 }, TENANT_A)).toThrow();
    expect(() => assertAdjustmentAppend({ ...valid, delta: 1.5 }, TENANT_A)).toThrow();
    expect(() => assertAdjustmentAppend({ ...valid, onHandAfter: -1 }, TENANT_A)).toThrow();
    expect(() => assertAdjustmentAppend({ ...valid, reservedAfter: 9 }, TENANT_A)).toThrow();
    expect(() => assertAdjustmentAppend({ ...valid, note: "x".repeat(201) }, TENANT_A)).toThrow();
    expect(() => assertAdjustmentAppend({ ...valid, note: "" }, TENANT_A)).toThrow();
    expect(() => assertAdjustmentAppend(valid, "tenant-b")).toThrow();
  });

  const shipment: InventoryAdjustmentAppend = {
    ...valid,
    kind: "order_shipment",
    delta: -5,
    onHandAfter: 5,
    reservedAfter: 0,
    actorId: null,
    orderRef: fid(0x401),
    fulfillmentOrderId: fid(0x501),
  };

  it("accepts an order_shipment row with no actor (actor-null behaviour is preserved, not tightened)", () => {
    expect(() => assertAdjustmentAppend(shipment, TENANT_A)).not.toThrow();
    expect(() => assertAdjustmentAppend({ ...valid, actorId: null }, TENANT_A)).not.toThrow();
  });

  it("order_shipment requires orderRef, fulfillmentOrderId, a negative delta and reason 'correction'", () => {
    expect(() => assertAdjustmentAppend({ ...shipment, orderRef: null }, TENANT_A)).toThrow();
    expect(() => assertAdjustmentAppend({ ...shipment, orderRef: "" }, TENANT_A)).toThrow();
    const { orderRef: _omitted, ...withoutOrder } = shipment;
    expect(() => assertAdjustmentAppend(withoutOrder, TENANT_A)).toThrow();
    expect(() =>
      assertAdjustmentAppend({ ...shipment, fulfillmentOrderId: null }, TENANT_A),
    ).toThrow();
    expect(() => assertAdjustmentAppend({ ...shipment, delta: 5 }, TENANT_A)).toThrow();
    expect(() => assertAdjustmentAppend({ ...shipment, delta: 0 }, TENANT_A)).toThrow();
    expect(() => assertAdjustmentAppend({ ...shipment, reason: "damaged" }, TENANT_A)).toThrow();
  });

  it("the order identity fields are order_shipment only", () => {
    expect(() => assertAdjustmentAppend({ ...valid, orderRef: fid(0x401) }, TENANT_A)).toThrow();
    expect(() =>
      assertAdjustmentAppend({ ...valid, fulfillmentOrderId: fid(0x501) }, TENANT_A),
    ).toThrow();
    expect(() =>
      assertAdjustmentAppend({ ...valid, orderRef: null, fulfillmentOrderId: null }, TENANT_A),
    ).not.toThrow();
  });

  const orderReturn: InventoryAdjustmentAppend = {
    ...valid,
    kind: "order_return",
    reason: "return_restock",
    delta: 2,
    onHandAfter: 10,
    reservedAfter: 3,
    actorId: "staff-1",
    orderRef: fid(0x401),
    returnRequestId: fid(0x601),
  };

  it("order_return accepts the exact positive shape (and an upper-case UUID return id)", () => {
    expect(() => assertAdjustmentAppend(orderReturn, TENANT_A)).not.toThrow();
    expect(() =>
      assertAdjustmentAppend(
        { ...orderReturn, returnRequestId: fid(0x601).toUpperCase() },
        TENANT_A,
      ),
    ).not.toThrow();
    expect(() =>
      assertAdjustmentAppend({ ...orderReturn, fulfillmentOrderId: null }, TENANT_A),
    ).not.toThrow();
  });

  it.each([
    ["null orderRef", { orderRef: null }],
    ["empty orderRef", { orderRef: "" }],
    ["space-only orderRef", { orderRef: "   " }],
    ["tab-only orderRef", { orderRef: "\t" }],
    ["newline-only orderRef", { orderRef: "\n" }],
    ["tab/newline/space orderRef", { orderRef: " \t\n " }],
    ["null returnRequestId", { returnRequestId: null }],
    ["non-UUID returnRequestId", { returnRequestId: "not-a-uuid" }],
    ["a fulfillmentOrderId", { fulfillmentOrderId: fid(0x501) }],
    ["delta 0", { delta: 0 }],
    ["negative delta", { delta: -2 }],
    ["reason correction", { reason: "correction" as const }],
    ["reason received", { reason: "received" as const }],
    ["null actorId", { actorId: null }],
    ["empty actorId", { actorId: "" }],
    ["space-only actorId", { actorId: "  " }],
    ["tab-only actorId", { actorId: "\t" }],
    ["newline-only actorId", { actorId: "\n" }],
    ["a tenant mismatch", { tenantId: "tenant-b" }],
  ])("order_return refuses %s", (_label, override) => {
    expect(() =>
      assertAdjustmentAppend(
        { ...orderReturn, ...override } as InventoryAdjustmentAppend,
        TENANT_A,
      ),
    ).toThrow();
  });

  it("order_return without a returnRequestId key at all is refused", () => {
    const { returnRequestId: _omitted, ...withoutReturn } = orderReturn;
    expect(() => assertAdjustmentAppend(withoutReturn, TENANT_A)).toThrow(/UUID returnRequestId/);
  });

  it("returnRequestId on order_shipment/receive/adjust/transfer legs is refused", () => {
    expect(() =>
      assertAdjustmentAppend({ ...shipment, returnRequestId: fid(0x601) }, TENANT_A),
    ).toThrow(/order_return only/);
    for (const kind of ["receive", "adjust", "transfer_out", "transfer_in"] as const) {
      expect(() =>
        assertAdjustmentAppend({ ...valid, kind, returnRequestId: fid(0x601) }, TENANT_A),
      ).toThrow();
    }
  });

  const orderRefund: InventoryAdjustmentAppend = {
    ...orderReturn,
    kind: "order_refund",
    returnRequestId: null,
    refundRequestId: fid(0x701),
  };

  it("order_refund is the twin of order_return with a refund id", () => {
    expect(() => assertAdjustmentAppend(orderRefund, TENANT_A)).not.toThrow();
  });

  it.each([
    ["a blank orderRef", { orderRef: " \t" }],
    ["no refundRequestId", { refundRequestId: null }],
    ["a non-UUID refundRequestId", { refundRequestId: "not-a-uuid" }],
    ["a returnRequestId", { returnRequestId: fid(0x601) }],
    ["a fulfillmentOrderId", { fulfillmentOrderId: fid(0x501) }],
    ["a negative delta", { delta: -2 }],
    ["another reason", { reason: "correction" as const }],
    ["a blank actorId", { actorId: "\n" }],
  ])("order_refund refuses %s", (_label, override) => {
    expect(() => assertAdjustmentAppend({ ...orderRefund, ...override }, TENANT_A)).toThrow();
  });

  it("a refundRequestId on any other kind is refused", () => {
    for (const entry of [valid, shipment, orderReturn]) {
      expect(() =>
        assertAdjustmentAppend({ ...entry, refundRequestId: fid(0x701) }, TENANT_A),
      ).toThrow(/refundRequestId|order_shipment\/order_return/);
    }
  });

  it("order_shipment rules are unchanged next to the new kind", () => {
    expect(() => assertAdjustmentAppend(shipment, TENANT_A)).not.toThrow();
    expect(() => assertAdjustmentAppend({ ...shipment, delta: 5 }, TENANT_A)).toThrow();
    expect(() =>
      assertAdjustmentAppend({ ...shipment, reason: "return_restock" }, TENANT_A),
    ).toThrow();
    expect(() =>
      assertAdjustmentAppend({ ...shipment, actorId: "staff-1" }, TENANT_A),
    ).not.toThrow();
  });
});
