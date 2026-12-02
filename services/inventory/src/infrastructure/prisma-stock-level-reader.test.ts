import { beforeEach, describe, expect, it } from "vitest";
import { createRecordingPrisma } from "../testing/recording-prisma";
import { itemId, P1, P2, TENANT_A, V1, W1 } from "../testing/stock-fixtures";
import { PrismaInventoryItemRepository } from "./prisma-inventory-item-repository";

beforeEach(() => {
  expect.hasAssertions();
});

function repoOver(recorder: ReturnType<typeof createRecordingPrisma>) {
  // outbox/context are never touched by the read path
  return new PrismaInventoryItemRepository({
    prisma: recorder.prisma,
    outbox: undefined as never,
    context: undefined as never,
  });
}

describe("PrismaInventoryItemRepository.findLevels", () => {
  it("ONE findMany with where {tenantId, productRef in ids, warehouseId?}", async () => {
    const recorder = createRecordingPrisma();
    await repoOver(recorder).findLevels({ productIds: [P1, P2] }, TENANT_A, recorder.prisma);
    const calls = recorder.delegateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.delegate).toBe("inventoryItem");
    expect(calls[0]?.method).toBe("findMany");
    expect((calls[0]?.args as { where: unknown }).where).toEqual({
      tenantId: TENANT_A,
      productRef: { in: [P1, P2] },
    });

    const narrowed = createRecordingPrisma();
    await repoOver(narrowed).findLevels(
      { productIds: [P1], warehouseId: W1 },
      TENANT_A,
      narrowed.prisma,
    );
    expect((narrowed.delegateCalls()[0]?.args as { where: unknown }).where).toEqual({
      tenantId: TENANT_A,
      productRef: { in: [P1] },
      warehouseId: W1,
    });
  });

  it("select lists only id, productRef, variantRef, warehouseId, onHand, reserved (no reservations include)", async () => {
    const recorder = createRecordingPrisma();
    await repoOver(recorder).findLevels({ productIds: [P1] }, TENANT_A, recorder.prisma);
    const args = recorder.delegateCalls()[0]?.args as Record<string, unknown>;
    expect(args["select"]).toEqual({
      id: true,
      productRef: true,
      variantRef: true,
      warehouseId: true,
      onHand: true,
      reserved: true,
    });
    expect(Object.keys(args)).not.toContain("include");
  });

  it("no tx → set_config first; with tx → reused", async () => {
    const scoped = createRecordingPrisma();
    await repoOver(scoped).findLevels({ productIds: [P1] }, TENANT_A);
    expect(scoped.calls.map((call) => call.kind)).toEqual([
      "transaction",
      "raw",
      "delegate",
      "transaction",
    ]);
    const raw = scoped.calls[1];
    expect(raw?.kind === "raw" && raw.values).toEqual([TENANT_A]);

    const reused = createRecordingPrisma();
    await repoOver(reused).findLevels({ productIds: [P1] }, TENANT_A, reused.prisma);
    expect(reused.calls.map((call) => call.kind)).toEqual(["delegate"]);
  });

  it("maps rows to records and an empty id list makes no call", async () => {
    const recorder = createRecordingPrisma({
      "inventoryItem.findMany": [
        { id: itemId(1), productRef: P1, variantRef: V1, warehouseId: W1, onHand: 5, reserved: 2 },
        {
          id: itemId(2),
          productRef: P2,
          variantRef: null,
          warehouseId: W1,
          onHand: 7,
          reserved: 0,
        },
      ],
    });
    const records = await repoOver(recorder).findLevels(
      { productIds: [P1, P2] },
      TENANT_A,
      recorder.prisma,
    );
    expect(records).toEqual([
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

    const none = createRecordingPrisma();
    expect(await repoOver(none).findLevels({ productIds: [] }, TENANT_A, none.prisma)).toEqual([]);
    expect(none.calls).toEqual([]);
  });
});
