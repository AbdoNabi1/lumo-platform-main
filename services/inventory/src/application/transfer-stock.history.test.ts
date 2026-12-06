import { beforeEach, describe, expect, it } from "vitest";
import { TransferStock } from "./transfer-stock.use-case";
import { fid, FIXED_NOW, P1, TENANT_A, V1, W1, W2 } from "../testing/stock-fixtures";
import { buildStockApp, type StockApp } from "../testing/stock-app";

beforeEach(() => {
  expect.hasAssertions();
});

const move = {
  tenantId: TENANT_A,
  productId: P1,
  variantId: V1,
  sourceWarehouseId: W1,
  destinationWarehouseId: W2,
} as const;

async function stocked(): Promise<StockApp> {
  const app = buildStockApp();
  await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, 3);
  return app;
}

async function levels(app: StockApp, warehouseId: string) {
  const item = await app.items.findByProductAndWarehouse(P1, warehouseId, TENANT_A, undefined, V1);
  return item === null ? null : [item.stockLevel.onHand, item.stockLevel.reserved];
}

describe("transfer stock history", () => {
  it("transfer 2 logs transfer_out -2 then transfer_in +2, same actor and createdAt, one tx", async () => {
    const app = await stocked();
    const result = await app.transfer.execute({
      ...move,
      quantity: 2,
      actorId: "staff-1",
      note: "rebalance",
    });
    expect(result.ok && result.value).toMatchObject({
      outcome: "transferred",
      sourceAvailable: 5,
      destinationAvailable: 2,
      historyIds: [fid(0x301), fid(0x302)],
    });
    const rows = await app.adjustments.list({ first: 10 }, TENANT_A);
    const out = rows.find((row) => row.kind === "transfer_out");
    const into = rows.find((row) => row.kind === "transfer_in");
    expect(out).toMatchObject({
      delta: -2,
      warehouseId: W1,
      onHandAfter: 8,
      reservedAfter: 3,
      reason: "correction",
      actorId: "staff-1",
      note: "rebalance",
      variantRef: V1,
      createdAt: FIXED_NOW,
    });
    expect(into).toMatchObject({
      delta: 2,
      warehouseId: W2,
      onHandAfter: 2,
      reservedAfter: 0,
      actorId: "staff-1",
      createdAt: FIXED_NOW,
    });
    expect(out?.itemId).toBe(result.ok ? result.value.sourceItemId : "");
    expect(into?.itemId).toBe(result.ok ? result.value.destinationItemId : "");
    expect(app.outboxStore.snapshot()).toHaveLength(2);
  });

  it("an explicit reason applies to both legs", async () => {
    const app = await stocked();
    await app.transfer.execute({ ...move, quantity: 1, actorId: "staff-1", reason: "count" });
    const rows = await app.adjustments.list({ first: 10 }, TENANT_A);
    expect(rows.map((row) => row.reason)).toEqual(["count", "count"]);
  });

  it("a second-leg failure persists neither leg, no history and no outbox row", async () => {
    const app = await stocked();
    let saves = 0;
    const realSave = app.items.save.bind(app.items);
    const failingItems = Object.create(app.items) as typeof app.items;
    failingItems.save = async (item, tenantId, tx) => {
      saves += 1;
      if (saves === 2) throw new Error("destination save failed");
      await realSave(item, tenantId, tx);
    };
    const transfer = new TransferStock({ ...app.deps, items: failingItems });

    await expect(transfer.execute({ ...move, quantity: 2, actorId: "staff-1" })).rejects.toThrow(
      "destination save failed",
    );

    expect(saves).toBe(2);
    expect(await levels(app, W1)).toEqual([10, 3]);
    expect(await levels(app, W2)).toBeNull();
    expect(await app.adjustments.list({ first: 10 }, TENANT_A)).toEqual([]);
    expect(app.outboxStore.snapshot()).toEqual([]);
  });

  it("same warehouse → 422", async () => {
    const app = await stocked();
    const result = await app.transfer.execute({ ...move, destinationWarehouseId: W1, quantity: 1 });
    expect(!result.ok && result.error.code).toBe("VALIDATION");
  });

  it("source below available → 409 and nothing written", async () => {
    const app = await stocked();
    const result = await app.transfer.execute({ ...move, quantity: 8, actorId: "staff-1" });
    expect(!result.ok && result.error.code).toBe("BUSINESS_RULE");
    expect(await levels(app, W1)).toEqual([10, 3]);
    expect(await levels(app, W2)).toBeNull();
    expect(await app.adjustments.list({ first: 10 }, TENANT_A)).toEqual([]);
    expect(app.outboxStore.snapshot()).toEqual([]);
  });

  it("an unknown source row is 404", async () => {
    const app = buildStockApp();
    const result = await app.transfer.execute({ ...move, quantity: 1 });
    expect(!result.ok && result.error.code).toBe("NOT_FOUND");
  });

  it("invalid reason or oversized note → 422, stock/history/outbox unchanged", async () => {
    const app = await stocked();
    const badReason = await app.transfer.execute({
      ...move,
      quantity: 1,
      reason: "adjusted" as never,
    });
    const badNote = await app.transfer.execute({ ...move, quantity: 1, note: "x".repeat(201) });
    expect(!badReason.ok && badReason.error.code).toBe("VALIDATION");
    expect(!badNote.ok && badNote.error.code).toBe("VALIDATION");
    expect(await levels(app, W1)).toEqual([10, 3]);
    expect(await levels(app, W2)).toBeNull();
    expect(await app.adjustments.list({ first: 10 }, TENANT_A)).toEqual([]);
    expect(app.outboxStore.snapshot()).toEqual([]);
  });

  it("no actor → both legs move, no history", async () => {
    const app = await stocked();
    const result = await app.transfer.execute({ ...move, quantity: 2 });
    expect(result.ok && result.value.historyIds).toEqual([]);
    expect(await levels(app, W2)).toEqual([2, 0]);
    expect(await app.adjustments.list({ first: 10 }, TENANT_A)).toEqual([]);
  });
});
