import { beforeEach, describe, expect, it } from "vitest";
import { fid, FIXED_NOW, P1, TENANT_A, V1, W1 } from "../testing/stock-fixtures";
import { buildStockApp } from "../testing/stock-app";

beforeEach(() => {
  expect.hasAssertions();
});

const target = { tenantId: TENANT_A, productId: P1, variantId: V1, warehouseId: W1 } as const;

describe("receive stock history", () => {
  it("receive 5 with reason received and actor staff-1 on an empty item logs {kind receive, delta 5, onHandAfter 5, reservedAfter 0, actorId staff-1, reason received}", async () => {
    const app = buildStockApp();
    const result = await app.receive.execute({
      ...target,
      quantity: 5,
      reason: "received",
      actorId: "staff-1",
    });
    expect(result.ok && result.value).toMatchObject({
      outcome: "received",
      historyId: fid(0x301),
      onHand: 5,
      reserved: 0,
      available: 5,
    });
    const rows = await app.adjustments.list({ first: 10 }, TENANT_A);
    expect(rows).toEqual([
      {
        id: fid(0x301),
        tenantId: TENANT_A,
        itemId: result.ok ? result.value.itemId : "",
        productRef: P1,
        variantRef: V1,
        warehouseId: W1,
        kind: "receive",
        reason: "received",
        delta: 5,
        onHandAfter: 5,
        reservedAfter: 0,
        actorId: "staff-1",
        note: null,
        createdAt: FIXED_NOW,
      },
    ]);
  });

  it("default reason is received, and a trimmed note is stored", async () => {
    const app = buildStockApp();
    await app.receive.execute({ ...target, quantity: 2, actorId: "staff-1", note: " supplier A " });
    const [row] = await app.adjustments.list({ first: 10 }, TENANT_A);
    expect(row).toMatchObject({ reason: "received", note: "supplier A" });
  });

  it("receiving onto existing stock records the on-hand after the change", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, 3);
    await app.receive.execute({ ...target, quantity: 4, actorId: "staff-1" });
    const [row] = await app.adjustments.list({ first: 10 }, TENANT_A);
    expect(row).toMatchObject({ delta: 4, onHandAfter: 14, reservedAfter: 3 });
  });

  it("quantity 0, -1 and 1.5 → 422", async () => {
    const app = buildStockApp();
    for (const quantity of [0, -1, 1.5, 2_147_483_648]) {
      const result = await app.receive.execute({ ...target, quantity, actorId: "staff-1" });
      expect(!result.ok && result.error.code).toBe("VALIDATION");
    }
    expect(await app.items.findByProduct(P1, TENANT_A)).toEqual([]);
  });

  it("receiving past the integer ceiling → 422 and nothing changes", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 2_147_483_647, 0);
    const result = await app.receive.execute({ ...target, quantity: 1, actorId: "staff-1" });
    expect(!result.ok && result.error.code).toBe("VALIDATION");
    expect(await app.adjustments.list({ first: 10 }, TENANT_A)).toEqual([]);
  });

  it("an invalid reason or a 201-char note → 422 and nothing changes", async () => {
    const app = buildStockApp();
    const badReason = await app.receive.execute({
      ...target,
      quantity: 2,
      actorId: "staff-1",
      reason: "adjusted" as never,
    });
    const badNote = await app.receive.execute({
      ...target,
      quantity: 2,
      actorId: "staff-1",
      note: "x".repeat(201),
    });
    expect(!badReason.ok && badReason.error.code).toBe("VALIDATION");
    expect(!badNote.ok && badNote.error.code).toBe("VALIDATION");
    expect(await app.items.findByProduct(P1, TENANT_A)).toEqual([]);
    expect(await app.adjustments.list({ first: 10 }, TENANT_A)).toEqual([]);
    expect(app.outboxStore.snapshot()).toEqual([]);
  });

  it("history append failure rolls back the item and the outbox", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, 0);
    const failing = {
      record: () => Promise.reject(new Error("history store down")),
      list: app.adjustments.list.bind(app.adjustments),
      claimOrderShipment: app.adjustments.claimOrderShipment.bind(app.adjustments),
      findOrderShipments: app.adjustments.findOrderShipments.bind(app.adjustments),
      claimOrderReturn: app.adjustments.claimOrderReturn.bind(app.adjustments),
      claimOrderRefund: app.adjustments.claimOrderRefund.bind(app.adjustments),
      findOrderLedger: app.adjustments.findOrderLedger.bind(app.adjustments),
    };
    const { ReceiveStock } = await import("./receive-stock.use-case");
    const receive = new ReceiveStock({ ...app.deps, adjustments: failing });

    await expect(receive.execute({ ...target, quantity: 5, actorId: "staff-1" })).rejects.toThrow(
      "history store down",
    );

    const item = await app.items.findByProductAndWarehouse(P1, W1, TENANT_A, undefined, V1);
    expect(item?.stockLevel.onHand).toBe(10);
    expect(app.outboxStore.snapshot()).toEqual([]);
  });

  it("no actor → no history", async () => {
    const app = buildStockApp();
    const result = await app.receive.execute({ ...target, quantity: 5 });
    expect(result.ok && result.value).toMatchObject({
      outcome: "received",
      historyId: null,
      onHand: 5,
    });
    expect(await app.adjustments.list({ first: 10 }, TENANT_A)).toEqual([]);
    expect(app.outboxStore.snapshot()).toHaveLength(1);
  });

  it("the admin path creates a multi-variant variant's own row, leaving a legacy null row alone", async () => {
    const app = buildStockApp();
    const legacyId = await app.seed(1, { productId: P1, warehouseId: W1, variantId: null }, 7, 0);
    const result = await app.receive.execute({
      ...target,
      productHasSingleVariant: false,
      quantity: 3,
      actorId: "staff-1",
    });
    expect(result.ok && result.value.itemId).not.toBe(legacyId);
    const rows = await app.items.findByProduct(P1, TENANT_A);
    expect(rows.map((row) => [row.variantRef, row.stockLevel.onHand])).toEqual([
      [null, 7],
      [V1, 3],
    ]);
  });
});
