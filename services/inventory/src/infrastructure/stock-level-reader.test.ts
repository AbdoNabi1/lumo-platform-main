import { beforeEach, describe, expect, it } from "vitest";
import { buildStockApp } from "../testing/stock-app";
import { itemId, P1, P2, P3, TENANT_A, TENANT_B, V1, W1, W2 } from "../testing/stock-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

describe("StockLevelReader over InMemoryInventoryItemRepository", () => {
  it("returns exact and legacy rows for the product ids", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 5, 2);
    await app.seed(2, { productId: P2, warehouseId: W1, variantId: null }, 7);
    await app.seed(3, { productId: P3, warehouseId: W1, variantId: null }, 9);
    const rows = await app.items.findLevels({ productIds: [P1, P2] }, TENANT_A);
    expect([...rows].sort((a, b) => a.itemId.localeCompare(b.itemId))).toEqual([
      { itemId: itemId(1), productId: P1, variantId: V1, warehouseId: W1, onHand: 5, reserved: 2 },
      {
        itemId: itemId(2),
        productId: P2,
        variantId: null,
        warehouseId: W1,
        onHand: 7,
        reserved: 0,
      },
    ]);
  });

  it("warehouseId narrows", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 5);
    await app.seed(2, { productId: P1, warehouseId: W2, variantId: V1 }, 6);
    const rows = await app.items.findLevels({ productIds: [P1], warehouseId: W2 }, TENANT_A);
    expect(rows.map((row) => row.itemId)).toEqual([itemId(2)]);
  });

  it("tenant isolation", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 5, 0, TENANT_A);
    await app.seed(2, { productId: P1, warehouseId: W1, variantId: V1 }, 6, 0, TENANT_B);
    const seenByA = await app.items.findLevels({ productIds: [P1] }, TENANT_A);
    expect(seenByA.map((row) => row.itemId)).toEqual([itemId(1)]);
    expect(await app.items.findLevels({ productIds: [P1] }, "tenant-c")).toEqual([]);
  });

  it("returns records without reservations", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 5, 3);
    const rows = await app.items.findLevels({ productIds: [P1] }, TENANT_A);
    expect(Object.keys(rows[0] ?? {}).sort()).toEqual(
      ["itemId", "onHand", "productId", "reserved", "variantId", "warehouseId"].sort(),
    );
    expect(rows[0]?.reserved).toBe(3);
  });

  it("an empty product id list reads nothing", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 5);
    expect(await app.items.findLevels({ productIds: [] }, TENANT_A)).toEqual([]);
  });
});
