import { beforeEach, describe, expect, it } from "vitest";
import {
  fid,
  FIXED_NOW,
  P1,
  P2,
  P3,
  TENANT_A,
  V1,
  V2A,
  V3A,
  V3B,
  W1,
} from "../testing/stock-fixtures";
import { buildStockApp, type StockApp } from "../testing/stock-app";
import type { AdjustInventoryInput } from "./adjust-inventory.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

const base = { tenantId: TENANT_A, productId: P1, variantId: V1, warehouseId: W1 } as const;

async function levelsOf(app: StockApp, productId = P1, variantId: string | undefined = V1) {
  const item = await app.items.findByProductAndWarehouse(
    productId,
    W1,
    TENANT_A,
    undefined,
    variantId,
  );
  return item === null
    ? null
    : { onHand: item.stockLevel.onHand, reserved: item.stockLevel.reserved };
}

async function snapshotOf(app: StockApp) {
  return {
    items: (await app.items.list({ first: 100 }, TENANT_A)).items.map((item) => [
      item.id.toString(),
      item.stockLevel.onHand,
      item.stockLevel.reserved,
    ]),
    history: (await app.adjustments.list({ first: 100 }, TENANT_A)).map((row) => row.id),
    outbox: app.outboxStore.snapshot().length,
  };
}

/** A fresh app with one item at onHand 10 / reserved 3 for P1/V1 at W1. */
async function stocked() {
  const app = buildStockApp();
  const itemId = await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, 3);
  return { app, itemId };
}

describe("adjust modes — R2 arithmetic (onHand 10 / reserved 3)", () => {
  it("available 5 → onHand 8, delta -2, history reservedAfter 3", async () => {
    const { app, itemId } = await stocked();
    const result = await app.adjust.execute({
      ...base,
      mode: "available",
      available: 5,
      actorId: "staff-1",
    });
    expect(result.ok && result.value).toMatchObject({
      outcome: "adjusted",
      itemId,
      onHand: 8,
      reserved: 3,
      available: 5,
    });
    const [row] = await app.adjustments.list({ first: 10 }, TENANT_A);
    expect(row).toMatchObject({ delta: -2, onHandAfter: 8, reservedAfter: 3, kind: "adjust" });
  });

  it("onHand 5 → available 2", async () => {
    const { app } = await stocked();
    const result = await app.adjust.execute({
      ...base,
      mode: "onHand",
      onHand: 5,
      actorId: "staff-1",
    });
    expect(result.ok && result.value).toMatchObject({ onHand: 5, reserved: 3, available: 2 });
    const [row] = await app.adjustments.list({ first: 10 }, TENANT_A);
    expect(row?.delta).toBe(-5);
  });

  it("onHand 2 → 409 BUSINESS_RULE, stock/history/outbox unchanged", async () => {
    const { app } = await stocked();
    const before = await snapshotOf(app);
    const result = await app.adjust.execute({
      ...base,
      mode: "onHand",
      onHand: 2,
      actorId: "staff-1",
    });
    expect(!result.ok && result.error.code).toBe("BUSINESS_RULE");
    expect(await snapshotOf(app)).toEqual(before);
  });

  it("available 7 → noop: no row change, no history, no event", async () => {
    const { app, itemId } = await stocked();
    const before = await snapshotOf(app);
    const result = await app.adjust.execute({
      ...base,
      mode: "available",
      available: 7,
      actorId: "staff-1",
    });
    expect(result.ok && result.value).toEqual({
      outcome: "noop",
      itemId,
      historyId: null,
      onHand: 10,
      reserved: 3,
      available: 7,
    });
    expect(await snapshotOf(app)).toEqual(before);
  });

  it("delta -5 → onHand 5 ok", async () => {
    const { app } = await stocked();
    const result = await app.adjust.execute({
      ...base,
      mode: "delta",
      delta: -5,
      actorId: "staff-1",
    });
    expect(result.ok && result.value).toMatchObject({ onHand: 5, available: 2 });
  });

  it("delta -8 → computed 2 below reserved → 409", async () => {
    const { app } = await stocked();
    const before = await snapshotOf(app);
    const result = await app.adjust.execute({
      ...base,
      mode: "delta",
      delta: -8,
      actorId: "staff-1",
    });
    expect(!result.ok && result.error.code).toBe("BUSINESS_RULE");
    expect(await snapshotOf(app)).toEqual(before);
  });

  it("delta -4 on onHand 3 / reserved 0 → 422, unchanged", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 3, 0);
    const before = await snapshotOf(app);
    const result = await app.adjust.execute({
      ...base,
      mode: "delta",
      delta: -4,
      actorId: "staff-1",
    });
    expect(!result.ok && result.error.code).toBe("VALIDATION");
    expect(!result.ok && JSON.stringify(result.error)).toContain("delta");
    expect(await snapshotOf(app)).toEqual(before);
  });

  it("delta 0 on an existing row is a noop", async () => {
    const { app } = await stocked();
    const before = await snapshotOf(app);
    const result = await app.adjust.execute({
      ...base,
      mode: "delta",
      delta: 0,
      actorId: "staff-1",
    });
    expect(result.ok && result.value.outcome).toBe("noop");
    expect(await snapshotOf(app)).toEqual(before);
  });

  it("onHand set to the same value is a noop (no event, no history)", async () => {
    const { app } = await stocked();
    const before = await snapshotOf(app);
    const result = await app.adjust.execute({
      ...base,
      mode: "onHand",
      onHand: 10,
      actorId: "staff-1",
    });
    expect(result.ok && result.value.outcome).toBe("noop");
    expect(await snapshotOf(app)).toEqual(before);
  });
});

describe("adjust modes — validation", () => {
  const invalid = async (input: unknown) => {
    const { app } = await stocked();
    const before = await snapshotOf(app);
    const result = await app.adjust.execute(input as AdjustInventoryInput);
    expect(!result.ok && result.error.code).toBe("VALIDATION");
    expect(await snapshotOf(app)).toEqual(before);
    return result;
  };

  it("none or several of onHand/available/delta → 422 on mode", async () => {
    const none = await invalid({ ...base, mode: "onHand" });
    expect(!none.ok && JSON.stringify(none.error)).toContain("mode");
    const several = await invalid({ ...base, mode: "onHand", onHand: 2, delta: 1 });
    expect(!several.ok && JSON.stringify(several.error)).toContain("mode");
    await invalid({ ...base, mode: "available", available: 2, delta: 1, onHand: 1 });
    await invalid({ ...base, mode: "delta", onHand: 5 }); // a quantity that does not match the mode
  });

  it("negative, fractional or > INT32 values → 422", async () => {
    await invalid({ ...base, mode: "onHand", onHand: -1 });
    await invalid({ ...base, mode: "available", available: -1 });
    await invalid({ ...base, mode: "available", available: 1.5 });
    await invalid({ ...base, mode: "delta", delta: 0.5 });
    await invalid({ ...base, mode: "onHand", onHand: 2_147_483_648 });
    await invalid({ ...base, mode: "delta", delta: -2_147_483_648 });
    await invalid({ ...base, mode: "onHand", onHand: "5" });
  });

  it("computed onHand above INT32 → 422", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 2_147_483_000, 0);
    const result = await app.adjust.execute({ ...base, mode: "delta", delta: 1000 });
    expect(!result.ok && result.error.code).toBe("VALIDATION");
    const again = await app.adjust.execute({
      ...base,
      mode: "available",
      available: 2_147_483_647,
    });
    expect(again.ok).toBe(true);
    const over = await app.adjust.execute({ ...base, mode: "delta", delta: 1 });
    expect(!over.ok && over.error.code).toBe("VALIDATION");
  });

  it("an invalid reason or a 201-char note → 422 and nothing changes", async () => {
    await invalid({ ...base, mode: "onHand", onHand: 4, reason: "adjusted", actorId: "staff-1" });
    await invalid({
      ...base,
      mode: "onHand",
      onHand: 4,
      note: "x".repeat(201),
      actorId: "staff-1",
    });
    await invalid({ ...base, mode: "onHand", onHand: 4, actorId: " " });
  });

  it("productHasSingleVariant without a variant is a 422 on variantId", async () => {
    const { app } = await stocked();
    const result = await app.adjust.execute({
      tenantId: TENANT_A,
      productId: P1,
      warehouseId: W1,
      productHasSingleVariant: true,
      mode: "onHand",
      onHand: 4,
    });
    expect(!result.ok && JSON.stringify(result.error)).toContain("variantId");
  });
});

describe("adjust modes — missing row", () => {
  it("available 5 creates the item and one history row", async () => {
    const app = buildStockApp();
    const result = await app.adjust.execute({
      ...base,
      mode: "available",
      available: 5,
      actorId: "staff-1",
    });
    expect(result.ok && result.value).toMatchObject({
      outcome: "created",
      onHand: 5,
      reserved: 0,
      available: 5,
    });
    expect(await levelsOf(app)).toEqual({ onHand: 5, reserved: 0 });
    const rows = await app.adjustments.list({ first: 10 }, TENANT_A);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ delta: 5, onHandAfter: 5, reservedAfter: 0, variantRef: V1 });
    expect(app.outboxStore.snapshot()).toHaveLength(1);
  });

  it("available 0 is a noop and creates no row", async () => {
    const app = buildStockApp();
    const result = await app.adjust.execute({
      ...base,
      mode: "available",
      available: 0,
      actorId: "staff-1",
    });
    expect(result.ok && result.value).toMatchObject({
      outcome: "noop",
      itemId: null,
      historyId: null,
    });
    expect(await levelsOf(app)).toBeNull();
    expect(await app.adjustments.list({ first: 10 }, TENANT_A)).toEqual([]);
  });

  it("delta +3 creates", async () => {
    const app = buildStockApp();
    const result = await app.adjust.execute({
      ...base,
      mode: "delta",
      delta: 3,
      actorId: "staff-1",
    });
    expect(result.ok && result.value.outcome).toBe("created");
    expect(await levelsOf(app)).toEqual({ onHand: 3, reserved: 0 });
  });

  it("delta 0 is a noop, no row", async () => {
    const app = buildStockApp();
    const result = await app.adjust.execute({ ...base, mode: "delta", delta: 0 });
    expect(result.ok && result.value.outcome).toBe("noop");
    expect(await levelsOf(app)).toBeNull();
  });

  it("delta -1 → 422", async () => {
    const app = buildStockApp();
    const result = await app.adjust.execute({ ...base, mode: "delta", delta: -1 });
    expect(!result.ok && result.error.code).toBe("VALIDATION");
    expect(await levelsOf(app)).toBeNull();
  });

  it("mode onHand → 404 (legacy)", async () => {
    const app = buildStockApp();
    const result = await app.adjust.execute({ ...base, mode: "onHand", onHand: 4 });
    expect(!result.ok && result.error.code).toBe("NOT_FOUND");
    expect(await levelsOf(app)).toBeNull();
  });
});

describe("adjust modes — history, actor and event", () => {
  it("default reason is correction; explicit reason and trimmed note stored", async () => {
    const { app } = await stocked();
    await app.adjust.execute({ ...base, mode: "onHand", onHand: 9, actorId: "staff-1" });
    await app.adjust.execute({
      ...base,
      mode: "onHand",
      onHand: 8,
      actorId: "staff-3",
      reason: "damaged",
      note: "  dropped a crate  ",
    });
    const [newest, older] = await app.adjustments.list({ first: 10 }, TENANT_A);
    expect(older).toMatchObject({
      reason: "correction",
      note: null,
      actorId: "staff-1",
      delta: -1,
    });
    expect(newest).toMatchObject({
      reason: "damaged",
      note: "dropped a crate",
      actorId: "staff-3",
      delta: -1,
      createdAt: FIXED_NOW,
    });
  });

  it("no actorId → stock changes, no history row", async () => {
    const { app } = await stocked();
    const result = await app.adjust.execute({ ...base, mode: "onHand", onHand: 9 });
    expect(result.ok && result.value).toMatchObject({
      outcome: "adjusted",
      historyId: null,
      onHand: 9,
    });
    expect(await app.adjustments.list({ first: 10 }, TENANT_A)).toEqual([]);
    expect(app.outboxStore.snapshot()).toHaveLength(1);
  });

  it("InventoryAdjusted payload is byte-identical with and without business reason and note", async () => {
    const payloadFor = async (extra: { reason?: "damaged"; note?: string }) => {
      const { app } = await stocked();
      await app.adjust.execute({
        ...base,
        mode: "onHand",
        onHand: 6,
        actorId: "staff-1",
        ...extra,
      });
      const [entry] = app.outboxStore.snapshot();
      return new TextDecoder().decode(entry?.payload ?? new Uint8Array());
    };
    const plain = await payloadFor({});
    const withReason = await payloadFor({ reason: "damaged", note: "box fell" });
    expect(plain).not.toBe("");
    expect(withReason).toBe(plain);
    expect(plain).toContain('"reason":"adjusted"');
    expect(plain).not.toContain("damaged");
  });
});

describe("adjust modes — R7 write rule", () => {
  it("multi-variant product with only a null row: editing V3a creates V3a's exact row and leaves the null row unchanged; same for V3b; each edit logs once with the new itemId", async () => {
    const app = buildStockApp();
    const legacyId = await app.seed(1, { productId: P3, warehouseId: W1, variantId: null }, 7, 0);
    const target = (variantId: string) =>
      ({
        tenantId: TENANT_A,
        productId: P3,
        variantId,
        warehouseId: W1,
        productHasSingleVariant: false,
      }) as const;

    const a = await app.adjust.execute({
      ...target(V3A),
      mode: "available",
      available: 4,
      actorId: "staff-1",
    });
    const b = await app.adjust.execute({
      ...target(V3B),
      mode: "delta",
      delta: 2,
      actorId: "staff-1",
    });

    expect(a.ok && a.value.outcome).toBe("created");
    expect(b.ok && b.value.outcome).toBe("created");
    const rows = await app.items.findByProduct(P3, TENANT_A);
    expect(rows).toHaveLength(3);
    const legacy = rows.find((row) => row.id.toString() === legacyId);
    expect(legacy?.stockLevel.onHand).toBe(7);
    expect(legacy?.variantRef).toBeNull();
    expect(rows.find((row) => row.variantRef === V3A)?.stockLevel.onHand).toBe(4);
    expect(rows.find((row) => row.variantRef === V3B)?.stockLevel.onHand).toBe(2);

    const history = await app.adjustments.list({ first: 10 }, TENANT_A);
    expect(history).toHaveLength(2);
    expect(history.map((row) => row.itemId)).not.toContain(legacyId);
    expect(history.map((row) => row.variantRef).sort()).toEqual([V3A, V3B]);
  });

  it("single-variant product with only a legacy row: updated in place, history variantRef = the variant, itemId = the legacy id", async () => {
    const app = buildStockApp();
    const legacyId = await app.seed(1, { productId: P1, warehouseId: W1, variantId: null }, 5, 0);
    const result = await app.adjust.execute({
      ...base,
      productHasSingleVariant: true,
      mode: "onHand",
      onHand: 8,
      actorId: "staff-1",
    });
    expect(result.ok && result.value).toMatchObject({
      outcome: "adjusted",
      itemId: legacyId,
      onHand: 8,
    });
    expect(await app.items.findByProduct(P1, TENANT_A)).toHaveLength(1);
    const [row] = await app.adjustments.list({ first: 10 }, TENANT_A);
    expect(row).toMatchObject({ itemId: legacyId, variantRef: V1, delta: 3 });
  });

  it("exact + legacy: the exact row is edited", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: null }, 5, 0);
    const exactId = await app.seed(2, { productId: P1, warehouseId: W1, variantId: V1 }, 10, 0);
    const result = await app.adjust.execute({
      ...base,
      productHasSingleVariant: true,
      mode: "onHand",
      onHand: 12,
    });
    expect(result.ok && result.value).toMatchObject({ itemId: exactId, onHand: 12 });
    const rows = await app.items.findByProduct(P1, TENANT_A);
    expect(rows.find((row) => row.variantRef === null)?.stockLevel.onHand).toBe(5);
  });

  it("multi-variant product, mode onHand on a variant with no exact row is 404 and leaves the null row alone", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P2, warehouseId: W1, variantId: null }, 5, 0);
    const result = await app.adjust.execute({
      tenantId: TENANT_A,
      productId: P2,
      variantId: V2A,
      warehouseId: W1,
      productHasSingleVariant: false,
      mode: "onHand",
      onHand: 9,
    });
    expect(!result.ok && result.error.code).toBe("NOT_FOUND");
    const rows = await app.items.findByProduct(P2, TENANT_A);
    expect(rows.map((row) => row.stockLevel.onHand)).toEqual([5]);
  });

  it("without productHasSingleVariant the legacy resolveStockRow rule still serves the call", async () => {
    const app = buildStockApp();
    const legacyId = await app.seed(1, { productId: P3, warehouseId: W1, variantId: null }, 7, 0);
    const result = await app.adjust.execute({
      tenantId: TENANT_A,
      productId: P3,
      variantId: V3A,
      warehouseId: W1,
      mode: "onHand",
      onHand: 9,
    });
    // the sole legacy row maps to ANY requested variant for legacy internal callers (unchanged)
    expect(result.ok && result.value).toMatchObject({
      outcome: "adjusted",
      itemId: legacyId,
      onHand: 9,
    });
  });

  it("another tenant's stock is never read or written", async () => {
    const app = buildStockApp();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, 0, "tenant-b");
    const result = await app.adjust.execute({ ...base, mode: "onHand", onHand: 3 });
    expect(!result.ok && result.error.code).toBe("NOT_FOUND");
    expect(fid(1)).toBe(P1);
  });
});
