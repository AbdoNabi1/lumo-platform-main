import { beforeEach, describe, expect, it } from "vitest";
import { ValidationError } from "@platform/utils";
import { SummarizeProductStock } from "./summarize-product-stock.use-case";
import { buildReadsApp } from "../testing/stock-reads";
import {
  fid,
  P1,
  P2,
  P3,
  TENANT_A,
  TENANT_B,
  V1,
  V2A,
  V2B,
  V2C,
  V3A,
  V3B,
  W1,
  W2,
  W3,
} from "../testing/stock-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

async function world() {
  const app = buildReadsApp();
  await app.registerWarehouse(W1, "Main");
  await app.registerWarehouse(W2, "Second");
  await app.registerWarehouse(W3, "Closed", { active: false });
  const spied = {
    findLevels: 0,
    list: 0,
  };
  const useCase = new SummarizeProductStock({
    levels: {
      findLevels: (query, tenantId) => {
        spied.findLevels += 1;
        return app.items.findLevels(query, tenantId);
      },
    },
    warehouses: {
      save: (w, t) => app.warehouses.save(w, t),
      findById: (id, t) => app.warehouses.findById(id, t),
      findByCode: (code, t) => app.warehouses.findByCode(code, t),
      list: (page, t) => {
        spied.list += 1;
        return app.warehouses.list(page, t);
      },
    },
  });
  return { app, useCase, spied };
}

async function summarize(
  useCase: SummarizeProductStock,
  products: Parameters<SummarizeProductStock["execute"]>[0]["products"],
  tenantId = TENANT_A,
) {
  const result = await useCase.execute({ tenantId, products });
  if (!result.ok) throw result.error;
  return result.value;
}

const tracked = (id: string) => ({ id, tracksInventory: true });
const untracked = (id: string) => ({ id, tracksInventory: false });

describe("SummarizeProductStock", () => {
  it("2 variants (1 tracked with 12 + 3 across two active locations, 1 untracked) → trackedVariantCount 1, stockAvailable 15", async () => {
    const { app, useCase } = await world();
    await app.seed(1, { productId: P2, warehouseId: W1, variantId: V2A }, 12);
    await app.seed(2, { productId: P2, warehouseId: W2, variantId: V2A }, 3);
    await app.seed(3, { productId: P2, warehouseId: W1, variantId: V2C }, 50); // untracked: never counted
    const [summary] = await summarize(useCase, [
      { productId: P2, variants: [tracked(V2A), untracked(V2C)] },
    ]);
    expect(summary).toEqual({ productId: P2, trackedVariantCount: 1, stockAvailable: 15 });
  });

  it("all untracked → stockAvailable null, trackedVariantCount 0", async () => {
    const { app, useCase } = await world();
    await app.seed(1, { productId: P2, warehouseId: W1, variantId: V2C }, 9);
    const [summary] = await summarize(useCase, [{ productId: P2, variants: [untracked(V2C)] }]);
    expect(summary).toEqual({ productId: P2, trackedVariantCount: 0, stockAvailable: null });
  });

  it("tracked but no rows → 0", async () => {
    const { useCase } = await world();
    const [summary] = await summarize(useCase, [{ productId: P1, variants: [tracked(V1)] }]);
    expect(summary).toEqual({ productId: P1, trackedVariantCount: 1, stockAvailable: 0 });
  });

  it("an inactive location is not summed (plan D1)", async () => {
    const { app, useCase } = await world();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 5);
    await app.seed(2, { productId: P1, warehouseId: W3, variantId: V1 }, 40);
    const [summary] = await summarize(useCase, [{ productId: P1, variants: [tracked(V1)] }]);
    expect(summary?.stockAvailable).toBe(5);
  });

  it("available is on hand minus reserved", async () => {
    const { app, useCase } = await world();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, 4);
    const [summary] = await summarize(useCase, [{ productId: P1, variants: [tracked(V1)] }]);
    expect(summary?.stockAvailable).toBe(6);
  });

  it("a legacy row of a one-variant product counts once", async () => {
    const { app, useCase } = await world();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: null }, 7, 2);
    const [summary] = await summarize(useCase, [{ productId: P1, variants: [tracked(V1)] }]);
    expect(summary).toEqual({ productId: P1, trackedVariantCount: 1, stockAvailable: 5 });
  });

  it("a legacy row of a multi-variant product is excluded", async () => {
    const { app, useCase } = await world();
    await app.seed(1, { productId: P3, warehouseId: W1, variantId: null }, 30);
    await app.seed(2, { productId: P3, warehouseId: W1, variantId: V3A }, 2);
    const [summary] = await summarize(useCase, [
      { productId: P3, variants: [tracked(V3A), tracked(V3B)] },
    ]);
    expect(summary).toEqual({ productId: P3, trackedVariantCount: 2, stockAvailable: 2 });
  });

  it("exact + legacy never double counts", async () => {
    const { app, useCase } = await world();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 6);
    await app.seed(2, { productId: P1, warehouseId: W1, variantId: null }, 100);
    const [summary] = await summarize(useCase, [{ productId: P1, variants: [tracked(V1)] }]);
    expect(summary?.stockAvailable).toBe(6);
  });

  it("an exact row of a variant that no longer exists is ignored", async () => {
    const { app, useCase } = await world();
    await app.seed(1, { productId: P2, warehouseId: W1, variantId: V2B }, 11);
    const [summary] = await summarize(useCase, [{ productId: P2, variants: [tracked(V2A)] }]);
    expect(summary).toEqual({ productId: P2, trackedVariantCount: 1, stockAvailable: 0 });
  });

  it("a page of 20 products triggers exactly ONE findLevels and ONE warehouses.list", async () => {
    const { app, useCase, spied } = await world();
    const products = Array.from({ length: 20 }, (_, i) => ({
      productId: fid(0x800 + i),
      variants: [tracked(fid(0x900 + i))],
    }));
    await app.seed(
      1,
      {
        productId: products[3]!.productId,
        warehouseId: W1,
        variantId: products[3]!.variants[0]!.id,
      },
      8,
    );
    const summaries = await summarize(useCase, products);
    expect(summaries).toHaveLength(20);
    expect(summaries.map((s) => s.stockAvailable).filter((n) => n !== 0)).toEqual([8]);
    expect(spied).toEqual({ findLevels: 1, list: 1 });
  });

  it("an empty input does no reads; more than 100 products is a 422", async () => {
    const { useCase, spied } = await world();
    expect(await summarize(useCase, [])).toEqual([]);
    expect(spied).toEqual({ findLevels: 0, list: 0 });
    const tooMany = Array.from({ length: 101 }, (_, i) => ({
      productId: fid(0xa00 + i),
      variants: [tracked(fid(0xb00 + i))],
    }));
    const result = await useCase.execute({ tenantId: TENANT_A, products: tooMany });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(ValidationError);
    expect(spied).toEqual({ findLevels: 0, list: 0 });
  });

  it("cross-tenant products yield no stock", async () => {
    const { app, useCase } = await world();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 25);
    const own = await summarize(useCase, [{ productId: P1, variants: [tracked(V1)] }]);
    expect(own[0]?.stockAvailable).toBe(25);
    const foreign = await summarize(
      useCase,
      [{ productId: P1, variants: [tracked(V1)] }],
      TENANT_B,
    );
    expect(foreign[0]).toEqual({ productId: P1, trackedVariantCount: 1, stockAvailable: 0 });
  });
});
