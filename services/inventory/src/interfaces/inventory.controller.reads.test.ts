import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { wireInventory } from "../composition";
import { FakeStockVariantSource } from "../testing/stock-reads";
import { fid, FIXED_NOW, P1, TENANT_A, V1 } from "../testing/stock-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

function wire() {
  const catalog = new FakeStockVariantSource();
  catalog.add({ id: P1, title: "Mug", variants: [{ id: V1, sku: "MUG-1" }] });
  let counter = 0;
  const wired = wireInventory({
    serializer: new InMemoryEventSerializer(),
    idGenerator: { generate: () => fid(0x800 + (counter += 1)) },
    clock: { now: () => FIXED_NOW },
    newHistoryId: () => fid(0x300 + (counter += 1)),
    stockVariantSource: catalog,
  });
  return wired;
}

describe("InventoryController reads", () => {
  it("listStockLevels 200 / 404 / 422 map through present()", async () => {
    const wired = wire();
    const registered = await wired.warehouse.register({
      tenantId: TENANT_A,
      code: "main",
      name: "Main",
    });
    expect(registered.status).toBe(201);
    const warehouseId = (registered.body as { warehouseId: string }).warehouseId;

    const ok = await wired.inventory.listStockLevels({ tenantId: TENANT_A });
    expect(ok.status).toBe(200);
    expect((ok.body as { items: unknown[]; locations: { id: string }[] }).items).toHaveLength(1);
    expect((ok.body as { locations: { id: string }[] }).locations[0]?.id).toBe(warehouseId);

    const missing = await wired.inventory.listStockLevels({
      tenantId: TENANT_A,
      warehouseId: fid(0x999),
    });
    expect(missing.status).toBe(404);

    const bad = await wired.inventory.listStockLevels({ tenantId: TENANT_A, after: "nope" });
    expect(bad.status).toBe(422);
  });

  it("listAdjustments 200 / 422", async () => {
    const wired = wire();
    const ok = await wired.inventory.listAdjustments({ tenantId: TENANT_A });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ items: [], pageInfo: { hasNextPage: false, endCursor: null } });

    const badCursor = await wired.inventory.listAdjustments({ tenantId: TENANT_A, after: "zz" });
    expect(badCursor.status).toBe(422);
    const noProduct = await wired.inventory.listAdjustments({ tenantId: TENANT_A, variantId: V1 });
    expect(noProduct.status).toBe(422);
  });

  it("the composition exposes the level reader and a history written by a staff receive is listed", async () => {
    const wired = wire();
    const registered = await wired.warehouse.register({
      tenantId: TENANT_A,
      code: "main",
      name: "Main",
    });
    const warehouseId = (registered.body as { warehouseId: string }).warehouseId;
    expect(wired.stockLevelReader).toBe(wired.inventoryItemRepository);
    const received = await wired.inventory.receive({
      tenantId: TENANT_A,
      productId: P1,
      variantId: V1,
      warehouseId,
      quantity: 4,
      actorId: "staff-1",
    });
    expect(received.status).toBe(200);
    const history = await wired.inventory.listAdjustments({ tenantId: TENANT_A, productId: P1 });
    expect((history.body as { items: { delta: number; kind: string }[] }).items).toMatchObject([
      { delta: 4, kind: "receive" },
    ]);
    const levels = await wired.inventory.listStockLevels({ tenantId: TENANT_A });
    expect((levels.body as { items: { totals: { onHand: number } }[] }).items[0]?.totals).toEqual({
      onHand: 4,
      reserved: 0,
      available: 4,
    });
  });
});
