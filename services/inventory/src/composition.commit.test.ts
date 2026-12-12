import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { beforeEach, describe, expect, it } from "vitest";
import {
  STOCK_TRANSACTION_OPTIONS,
  wireCommitFulfillmentStock,
  wireInventory,
  wireReleaseOrderReservations,
} from "./composition";
import { createRecordingPrisma } from "./testing/recording-prisma";
import { fid, FIXED_NOW, historyIdCounter, P1, TENANT_A, V1, W1 } from "./testing/stock-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

const ORDER = fid(0x700);
const F1 = fid(0x801);

function deps() {
  let counter = 0;
  return {
    serializer: new InMemoryEventSerializer(),
    idGenerator: { generate: () => fid(0x400 + (counter += 1)) },
    clock: { now: () => FIXED_NOW },
    newHistoryId: historyIdCounter(),
  };
}

describe("wireInventory — fulfilment stock coordinators (in-memory composition)", () => {
  it("exposes the commit coordinator, the release coordinator and the shared tenant unit of work", () => {
    const inventory = wireInventory(deps());
    expect(inventory.commitFulfillmentStock).toBeDefined();
    expect(inventory.releaseOrderReservations).toBeDefined();
    expect(inventory.tenantUnitOfWork).toBeDefined();
  });

  it("commits stock reserved through the controller, writing one order_shipment row without an actor", async () => {
    const inventory = wireInventory(deps());
    await inventory.inventory.receive({
      tenantId: TENANT_A,
      productId: P1,
      variantId: V1,
      warehouseId: W1,
      quantity: 10,
    });
    const reserved = await inventory.inventory.reserve({
      tenantId: TENANT_A,
      productId: P1,
      variantId: V1,
      warehouseId: W1,
      quantity: 4,
      reference: ORDER,
    });
    expect(reserved.status).toBe(201);

    const result = await inventory.commitFulfillmentStock.execute({
      tenantId: TENANT_A,
      fulfillmentOrderId: F1,
      orderRef: ORDER,
      lines: [{ lineRef: "line:0:legacy", productId: P1, variantId: V1, quantity: 4 }],
    });

    expect(result.ok && result.value.outcomes[0]).toMatchObject({
      reason: "committed",
      committed: 4,
    });
    const rows = await inventory.adjustmentLog.list(
      { first: 10, includeOrderShipments: true },
      TENANT_A,
    );
    expect(rows.filter((row) => row.kind === "order_shipment")).toMatchObject([
      { delta: -4, actorId: null, orderRef: ORDER, fulfillmentOrderId: F1 },
    ]);
  });

  it("the release coordinator releases through the shared stores inside the shared unit of work", async () => {
    const inventory = wireInventory(deps());
    await inventory.inventory.receive({
      tenantId: TENANT_A,
      productId: P1,
      variantId: V1,
      warehouseId: W1,
      quantity: 10,
    });
    await inventory.inventory.reserve({
      tenantId: TENANT_A,
      productId: P1,
      variantId: V1,
      warehouseId: W1,
      quantity: 4,
      reference: ORDER,
    });

    const released = await inventory.tenantUnitOfWork.run(TENANT_A, (tx) =>
      inventory.releaseOrderReservations.executeIn(
        { tenantId: TENANT_A, orderRef: ORDER, productIds: [P1] },
        tx,
      ),
    );

    expect(released).toEqual({ ok: true, value: { released: 1, units: 4 } });
    const row = await inventory.inventoryItemRepository.findByProductAndWarehouse(
      P1,
      W1,
      TENANT_A,
      undefined,
      V1,
    );
    expect(row?.stockLevel.reserved).toBe(0);
  });
});

describe("Prisma composition — worker factories", () => {
  it("wireCommitFulfillmentStock's execute scopes the tenant, locks the order FIRST and uses the 30 s / 10 s transaction", async () => {
    const recording = createRecordingPrisma();
    const commit = wireCommitFulfillmentStock({ ...deps(), prisma: recording.prisma });

    // the recorder has no stock rows: every line is not_reserved, which is enough to observe the statement order
    const result = await commit.execute({
      tenantId: TENANT_A,
      fulfillmentOrderId: F1,
      orderRef: ORDER,
      lines: [{ lineRef: "a", productId: P1, variantId: V1, quantity: 1 }],
    });

    expect(result.ok && result.value.outcomes[0]?.reason).toBe("not_reserved");
    expect(recording.transactionOptions).toEqual([
      {
        maxWait: STOCK_TRANSACTION_OPTIONS.maxWaitMs,
        timeout: STOCK_TRANSACTION_OPTIONS.timeoutMs,
      },
    ]);
    const sql = recording.calls.flatMap((call) => (call.kind === "raw" ? [call.sql] : []));
    expect(sql[0]).toContain("app.tenant_id"); // runInTenantTransaction
    expect(sql[1]).toContain("app.tenant_id"); // lockOrderForStock scopes again (idempotent)
    expect(sql[2]).toContain("lock_timeout");
    expect(sql[3]).toContain("FOR UPDATE");
    const firstRead = recording.calls.findIndex((call) => call.kind === "delegate");
    const lock = recording.calls.findIndex(
      (call) => call.kind === "raw" && call.sql.includes("FOR UPDATE"),
    );
    expect(lock).toBeGreaterThan(-1);
    expect(lock).toBeLessThan(firstRead);
  });

  it("wireReleaseOrderReservations builds a coordinator that never opens a transaction", async () => {
    const recording = createRecordingPrisma();
    const release = wireReleaseOrderReservations({ ...deps(), prisma: recording.prisma });
    const result = await release.executeIn(
      { tenantId: TENANT_A, orderRef: ORDER, productIds: [] },
      recording.prisma,
    );
    expect(result).toEqual({ ok: true, value: { released: 0, units: 0 } });
    expect(recording.transactionOptions).toEqual([]);
  });
});
