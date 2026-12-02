import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { beforeEach, describe, expect, it } from "vitest";
import { wireInventory } from "./composition";
import { fid, FIXED_NOW, historyIdCounter, P1, TENANT_A, V1, W1 } from "./testing/stock-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

function wire() {
  let counter = 0;
  return wireInventory({
    serializer: new InMemoryEventSerializer(),
    idGenerator: { generate: () => fid(0x400 + (counter += 1)) },
    clock: { now: () => FIXED_NOW },
    newHistoryId: historyIdCounter(),
  });
}

const target = { tenantId: TENANT_A, productId: P1, variantId: V1, warehouseId: W1 } as const;

describe("wireInventory — staff stock history (in-memory composition)", () => {
  it("the three controllers write history through the composed log, in the same transaction as the stock", async () => {
    const inventory = wire();
    const received = await inventory.inventory.receive({
      ...target,
      quantity: 10,
      actorId: "staff-1",
    });
    const adjusted = await inventory.inventory.adjust({
      ...target,
      mode: "delta",
      delta: -3,
      actorId: "staff-1",
      reason: "damaged",
    });
    const transferred = await inventory.inventory.transfer({
      tenantId: TENANT_A,
      productId: P1,
      variantId: V1,
      sourceWarehouseId: W1,
      destinationWarehouseId: fid(0x102),
      quantity: 2,
      actorId: "staff-3",
    });
    expect([received.status, adjusted.status, transferred.status]).toEqual([200, 200, 200]);

    const rows = await inventory.adjustmentLog.list({ first: 10 }, TENANT_A);
    expect(rows.map((row) => [row.kind, row.delta, row.reason, row.actorId]).sort()).toEqual(
      [
        ["adjust", -3, "damaged", "staff-1"],
        ["receive", 10, "received", "staff-1"],
        ["transfer_in", 2, "correction", "staff-3"],
        ["transfer_out", -2, "correction", "staff-3"],
      ].sort(),
    );
    expect(rows.every((row) => row.createdAt.getTime() === FIXED_NOW.getTime())).toBe(true);
  });

  it("calls without an actor (internal flows) are not logged, and a refusal logs nothing", async () => {
    const inventory = wire();
    await inventory.inventory.receive({ ...target, quantity: 10 });
    const refused = await inventory.inventory.adjust({
      ...target,
      mode: "available",
      available: -1,
      actorId: "staff-1",
    });
    expect(refused.status).toBe(422);
    expect(await inventory.adjustmentLog.list({ first: 10 }, TENANT_A)).toEqual([]);
    expect(await inventory.adjustmentLog.list({ first: 10 }, "tenant-b")).toEqual([]);
  });

  it("history ids come from the injected newHistoryId, never from an event id", async () => {
    const inventory = wire();
    const response = await inventory.inventory.receive({
      ...target,
      quantity: 1,
      actorId: "staff-1",
    });
    expect(response.body).toMatchObject({ historyId: fid(0x301) });
  });
});
