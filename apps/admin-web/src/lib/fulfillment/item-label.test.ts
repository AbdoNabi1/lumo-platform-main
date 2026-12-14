import { describe, expect, it } from "vitest";
import { item } from "./test-fixtures";
import { labelFulfilmentItem } from "./item-label";

const lines = [
  item({ id: "a", productId: "product-a", name: "Shirt", variantTitle: "Red" }),
  item({ id: "b", productId: "product-a", name: "Shirt", variantTitle: "Blue" }),
  item({ id: "c", productId: "product-c", name: "Hat" }),
  item({ id: "d", productId: "product-d", name: "Mug" }),
  item({ id: "e", productId: "product-d", name: "Cup" }),
];

describe("labelFulfilmentItem", () => {
  it("names a ref'd item by exactly its order line, with its variant", () => {
    expect(
      labelFulfilmentItem({ productRef: "product-a", quantity: 2, orderItemRef: "b" }, lines),
    ).toEqual({
      quantity: 2,
      name: "Shirt",
      variantTitle: "Blue",
      legacy: false,
    });
  });

  it("does not name an item whose ref disagrees with its product (a data-integrity issue, not a fallback)", () => {
    expect(
      labelFulfilmentItem({ productRef: "product-c", quantity: 1, orderItemRef: "a" }, lines),
    ).toMatchObject({
      name: null,
      legacy: false,
    });
    expect(
      labelFulfilmentItem({ productRef: "product-a", quantity: 1, orderItemRef: "zzz" }, lines)
        .name,
    ).toBeNull();
  });

  it("a ref-less legacy item is named by its product, flagged legacy, with the stored quantity and no variant", () => {
    expect(labelFulfilmentItem({ productRef: "product-c", quantity: 3 }, lines)).toEqual({
      quantity: 3,
      name: "Hat",
      variantTitle: null,
      legacy: true,
    });
    // two lines of one product that share a name are still one name
    expect(labelFulfilmentItem({ productRef: "product-a", quantity: 1 }, lines).name).toBe("Shirt");
  });

  it("a legacy item whose product has different names, or no line, is never guessed", () => {
    expect(labelFulfilmentItem({ productRef: "product-d", quantity: 1 }, lines).name).toBeNull();
    expect(labelFulfilmentItem({ productRef: "product-zzz", quantity: 1 }, lines)).toMatchObject({
      name: null,
      legacy: true,
    });
  });
});
