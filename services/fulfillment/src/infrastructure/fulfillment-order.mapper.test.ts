import { beforeEach, describe, expect, it } from "vitest";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import {
  FULFILLMENT_ITEM_REF_MAX_LENGTH,
  FulfillmentItem,
} from "../domain/value-objects/fulfillment-item";
import { FulfillmentOrderMapper, type FulfillmentOrderRow } from "./fulfillment-order.mapper";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "00000000-0000-4000-8000-0000000000a1";

function product(value: string): ProductRef {
  const result = ProductRef.create(value);
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

function item(refs: { orderItemRef?: string; variantRef?: string } = {}): FulfillmentItem {
  const result = FulfillmentItem.create(product("product-1"), 2, refs);
  if (!result.ok) throw new Error("invalid fixture");
  return result.value;
}

function rowOf(items: FulfillmentOrderRow["items"]): FulfillmentOrderRow {
  return {
    id: "ff-1",
    orderRef: "order-1",
    items,
    status: "created",
    carrierReference: {},
    trackingNumber: null,
    packages: [],
    deliveredAt: null,
    version: 1,
  };
}

describe("FulfillmentItem refs", () => {
  it("trims refs and treats blank ones as absent", () => {
    const trimmed = item({ orderItemRef: "  line-1  ", variantRef: "   " });

    expect(trimmed.orderItemRef).toBe("line-1");
    expect(trimmed.variantRef).toBeUndefined();
  });

  it("keeps the positional signature working and equal to a ref-less item", () => {
    const plain = FulfillmentItem.create(product("product-1"), 2);

    expect(plain.ok && plain.value.orderItemRef).toBeUndefined();
    expect(plain.ok && plain.value.equals(item())).toBe(true);
    expect(item({ orderItemRef: "a" }).equals(item({ orderItemRef: "b" }))).toBe(false);
  });

  it("rejects refs over the maximum length", () => {
    const tooLong = "x".repeat(FULFILLMENT_ITEM_REF_MAX_LENGTH + 1);

    const result = FulfillmentItem.create(product("product-1"), 1, {
      orderItemRef: tooLong,
      variantRef: tooLong,
    });

    expect(result.ok).toBe(false);
    expect(!result.ok && result.error.fields.map((field) => field.field)).toEqual([
      "orderItemRef",
      "variantRef",
    ]);
    expect(
      FulfillmentItem.create(product("product-1"), 1, {
        orderItemRef: "x".repeat(FULFILLMENT_ITEM_REF_MAX_LENGTH),
      }).ok,
    ).toBe(true);
  });
});

describe("FulfillmentOrderMapper — manual hand-off fields and dispatch marker", () => {
  const dispatchedAt = new Date("2026-12-13T10:00:00.000Z");

  it("reads the three columns, treating null/absent as undefined", () => {
    const filled = FulfillmentOrderMapper.toDomain({
      ...rowOf([{ productRef: "product-1", quantity: 1 }]),
      manualCarrierName: "Local Courier",
      trackingUrl: "https://track.example/1",
      dispatchedAt,
    });
    const nulls = FulfillmentOrderMapper.toDomain({
      ...rowOf([{ productRef: "product-1", quantity: 1 }]),
      manualCarrierName: null,
      trackingUrl: null,
      dispatchedAt: null,
    });
    const legacy = FulfillmentOrderMapper.toDomain(
      rowOf([{ productRef: "product-1", quantity: 1 }]),
    );

    expect(filled.manualCarrierName).toBe("Local Courier");
    expect(filled.trackingUrl).toBe("https://track.example/1");
    expect(filled.dispatchedAt).toEqual(dispatchedAt);
    for (const order of [nulls, legacy]) {
      expect(order.manualCarrierName).toBeUndefined();
      expect(order.trackingUrl).toBeUndefined();
      expect(order.dispatchedAt).toBeUndefined();
    }
  });

  it("writes them back, null when absent", () => {
    const filled = FulfillmentOrderMapper.toRow(
      FulfillmentOrderMapper.toDomain({
        ...rowOf([{ productRef: "product-1", quantity: 1 }]),
        manualCarrierName: "Local Courier",
        trackingUrl: "https://track.example/1",
        dispatchedAt,
      }),
      TENANT,
    );
    const empty = FulfillmentOrderMapper.toRow(
      FulfillmentOrderMapper.toDomain(rowOf([{ productRef: "product-1", quantity: 1 }])),
      TENANT,
    );

    expect(filled).toMatchObject({
      manualCarrierName: "Local Courier",
      trackingUrl: "https://track.example/1",
      dispatchedAt,
    });
    expect(empty).toMatchObject({ manualCarrierName: null, trackingUrl: null, dispatchedAt: null });
  });
});

describe("FulfillmentOrderMapper — item refs through the JSON column", () => {
  it("round-trips both refs", () => {
    const order = FulfillmentOrder.create(UniqueEntityId.from("ff-1"), "order-1", [
      item({ orderItemRef: "line-1", variantRef: "variant-red" }),
    ]);

    const row = FulfillmentOrderMapper.toRow(order, TENANT);
    const back = FulfillmentOrderMapper.toDomain({ ...row, carrierReference: {} });

    expect(row.items).toEqual([
      { productRef: "product-1", quantity: 2, orderItemRef: "line-1", variantRef: "variant-red" },
    ]);
    expect(back.items[0]?.orderItemRef).toBe("line-1");
    expect(back.items[0]?.variantRef).toBe("variant-red");
  });

  it("emits each ref key only when defined, so a legacy item's JSON is byte-identical", () => {
    const order = FulfillmentOrder.create(UniqueEntityId.from("ff-1"), "order-1", [
      item(),
      item({ orderItemRef: "line-2" }),
    ]);

    const row = FulfillmentOrderMapper.toRow(order, TENANT);

    expect(JSON.stringify(row.items[0])).toBe('{"productRef":"product-1","quantity":2}');
    expect(row.items[1]).toEqual({ productRef: "product-1", quantity: 2, orderItemRef: "line-2" });
  });

  it("reads a legacy row (no refs) and a half-filled one", () => {
    const back = FulfillmentOrderMapper.toDomain(
      rowOf([
        { productRef: "product-1", quantity: 1 },
        { productRef: "product-2", quantity: 3, variantRef: "v" },
      ]),
    );

    expect(back.items[0]?.orderItemRef).toBeUndefined();
    expect(back.items[0]?.variantRef).toBeUndefined();
    expect(back.items[1]?.orderItemRef).toBeUndefined();
    expect(back.items[1]?.variantRef).toBe("v");
  });
});
