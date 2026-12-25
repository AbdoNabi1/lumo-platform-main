import { ConcurrencyError } from "@platform/utils";
import { beforeEach, describe, expect, it } from "vitest";
import { AdjustInventory } from "./adjust-inventory.use-case";
import { P1, TENANT_A, V1, W1 } from "../testing/stock-fixtures";
import { buildStockApp } from "../testing/stock-app";
import { TransferStock } from "./transfer-stock.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

const target = { tenantId: TENANT_A, productId: P1, variantId: V1, warehouseId: W1 } as const;

describe("staff stock writes roll back as one unit (in-memory tenant transaction)", () => {
  it("a throw from adjustments.record restores item, reservation set and outbox entries", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, 3);
    const failing = {
      record: () => Promise.reject(new Error("history append failed")),
      list: app.adjustments.list.bind(app.adjustments),
      claimOrderShipment: app.adjustments.claimOrderShipment.bind(app.adjustments),
      findOrderShipments: app.adjustments.findOrderShipments.bind(app.adjustments),
      claimOrderReturn: app.adjustments.claimOrderReturn.bind(app.adjustments),
      claimOrderRefund: app.adjustments.claimOrderRefund.bind(app.adjustments),
      findOrderLedger: app.adjustments.findOrderLedger.bind(app.adjustments),
    };
    const adjust = new AdjustInventory({ ...app.deps, adjustments: failing });

    await expect(
      adjust.execute({ ...target, mode: "onHand", onHand: 5, actorId: "staff-1" }),
    ).rejects.toThrow("history append failed");

    const item = await app.items.findByProductAndWarehouse(P1, W1, TENANT_A, undefined, V1);
    expect(item?.stockLevel.onHand).toBe(10);
    expect(item?.stockLevel.reserved).toBe(3);
    expect(item?.reservations).toHaveLength(1);
    expect(app.outboxStore.snapshot()).toEqual([]);
    expect(await app.adjustments.list({ first: 10 }, TENANT_A)).toEqual([]);
  });

  it("a ConcurrencyError from the second save restores the first", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, 0);
    const realSave = app.items.save.bind(app.items);
    let saves = 0;
    const racing = Object.create(app.items) as typeof app.items;
    racing.save = async (item, tenantId, tx) => {
      saves += 1;
      if (saves === 2) throw new ConcurrencyError("InventoryItem was modified concurrently");
      await realSave(item, tenantId, tx);
    };
    const transfer = new TransferStock({ ...app.deps, items: racing });

    await expect(
      transfer.execute({
        tenantId: TENANT_A,
        productId: P1,
        variantId: V1,
        sourceWarehouseId: W1,
        destinationWarehouseId: "00000000-0000-4000-8000-000000000102",
        quantity: 4,
        actorId: "staff-1",
      }),
    ).rejects.toBeInstanceOf(ConcurrencyError);

    const source = await app.items.findByProductAndWarehouse(P1, W1, TENANT_A, undefined, V1);
    expect(source?.stockLevel.onHand).toBe(10);
    expect(app.outboxStore.snapshot()).toEqual([]);
    expect(await app.adjustments.list({ first: 10 }, TENANT_A)).toEqual([]);
  });

  it("after rollback a retry of the same input succeeds once", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, 0);
    let failNext = true;
    const flaky = {
      record: (...args: Parameters<typeof app.adjustments.record>) => {
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error("transient"));
        }
        return app.adjustments.record(...args);
      },
      list: app.adjustments.list.bind(app.adjustments),
      claimOrderShipment: app.adjustments.claimOrderShipment.bind(app.adjustments),
      findOrderShipments: app.adjustments.findOrderShipments.bind(app.adjustments),
      claimOrderReturn: app.adjustments.claimOrderReturn.bind(app.adjustments),
      claimOrderRefund: app.adjustments.claimOrderRefund.bind(app.adjustments),
      findOrderLedger: app.adjustments.findOrderLedger.bind(app.adjustments),
    };
    const adjust = new AdjustInventory({ ...app.deps, adjustments: flaky });
    const input = { ...target, mode: "delta", delta: 4, actorId: "staff-1" } as const;

    await expect(adjust.execute(input)).rejects.toThrow("transient");
    const retried = await adjust.execute(input);

    expect(retried.ok && retried.value).toMatchObject({ outcome: "adjusted", onHand: 14 });
    expect(await app.adjustments.list({ first: 10 }, TENANT_A)).toHaveLength(1);
    expect(app.outboxStore.snapshot()).toHaveLength(1);
    const item = await app.items.findByProductAndWarehouse(P1, W1, TENANT_A, undefined, V1);
    expect(item?.stockLevel.onHand).toBe(14);
  });
});
