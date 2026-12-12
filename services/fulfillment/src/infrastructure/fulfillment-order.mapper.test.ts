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
