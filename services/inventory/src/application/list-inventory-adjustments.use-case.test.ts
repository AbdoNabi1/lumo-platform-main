import { beforeEach, describe, expect, it } from "vitest";
import { ValidationError } from "@platform/utils";
import type { InventoryAdjustmentAppend } from "../domain/stock-adjustment";
import { InMemoryInventoryAdjustmentLog } from "../infrastructure/in-memory-inventory-adjustment-log";
import { buildStockApp } from "../testing/stock-app";
import {
  fid,
  FIXED_NOW,
  itemId,
  P1,
  P2,
  P3,
  TENANT_A,
  TENANT_B,
  V1,
  V2A,
  V2B,
  W1,
  W2,
} from "../testing/stock-fixtures";
import { encodeHistoryCursor } from "./history-cursor";
import { ListInventoryAdjustments } from "./list-inventory-adjustments.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

function build() {
  const app = buildStockApp();
  let now = FIXED_NOW;
  const log = new InMemoryInventoryAdjustmentLog({ clock: { now: () => now } });
  const useCase = new ListInventoryAdjustments({ adjustments: log, items: app.items });
  let n = 0;
  async function record(
    overrides: Partial<InventoryAdjustmentAppend>,
    at: Date = now,
  ): Promise<string> {
    now = at;
    n += 1;
    const entry: InventoryAdjustmentAppend = {
      id: fid(0x300 + n),
      tenantId: TENANT_A,
      itemId: itemId(1),
      productRef: P1,
      variantRef: V1,
      warehouseId: W1,
      kind: "adjust",
      reason: "correction",
      delta: 1,
      onHandAfter: 5,
      reservedAfter: 0,
      actorId: "staff-1",
      note: null,
      ...overrides,
    };
    await log.record([entry], entry.tenantId, undefined);
    return entry.id;
  }
  async function list(input: Parameters<ListInventoryAdjustments["execute"]>[0]) {
    const result = await useCase.execute(input);
    if (!result.ok) throw result.error;
    return result.value;
  }
  return { app, record, list, useCase };
}

const minute = (m: number): Date => new Date(FIXED_NOW.getTime() + m * 60_000);

describe("ListInventoryAdjustments", () => {
  it("variantId filter, newest first", async () => {
    const h = build();
    const oldest = await h.record({ variantRef: V1 }, minute(0));
    await h.record({ variantRef: V2A, productRef: P2 }, minute(1));
    const newest = await h.record({ variantRef: V1 }, minute(2));
    const page = await h.list({ tenantId: TENANT_A, productId: P1, variantId: V1 });
    expect(page.items.map((entry) => entry.id)).toEqual([newest, oldest]);
    expect(page.pageInfo.hasNextPage).toBe(false);
  });

  it("warehouseId and productId narrow the history", async () => {
    const h = build();
    await h.record({ warehouseId: W1 }, minute(0));
    const second = await h.record({ warehouseId: W2 }, minute(1));
    await h.record({ productRef: P2, variantRef: V2A, warehouseId: W2 }, minute(2));
    const page = await h.list({ tenantId: TENANT_A, productId: P1, warehouseId: W2 });
    expect(page.items.map((entry) => entry.id)).toEqual([second]);
  });

  it("cursor stable with equal createdAt", async () => {
    const h = build();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) ids.push(await h.record({}, minute(0)));
    const page1 = await h.list({ tenantId: TENANT_A, first: 2 });
    const page2 = await h.list({ tenantId: TENANT_A, first: 2, after: page1.pageInfo.endCursor! });
    const page3 = await h.list({ tenantId: TENANT_A, first: 2, after: page2.pageInfo.endCursor! });
    expect(page1.pageInfo.hasNextPage).toBe(true);
    expect(page3.pageInfo.hasNextPage).toBe(false);
    const seen = [...page1.items, ...page2.items, ...page3.items].map((entry) => entry.id);
    expect(seen).toEqual([...ids].reverse());
  });

  it("a cursor of a row that no longer exists is just a key boundary", async () => {
    const h = build();
    const a = await h.record({}, minute(0));
    await h.record({}, minute(2));
    const ghost = encodeHistoryCursor({ createdAt: minute(1), id: fid(0x3ff) });
    const page = await h.list({ tenantId: TENANT_A, after: ghost });
    expect(page.items.map((entry) => entry.id)).toEqual([a]);
  });

  it("malformed cursor → 422", async () => {
    const h = build();
    const result = await h.useCase.execute({ tenantId: TENANT_A, after: "garbage!" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(ValidationError);
    expect((result.error as ValidationError).fields.map((f) => f.field)).toEqual(["after"]);
  });

  it("variantId without productId → 422", async () => {
    const h = build();
    const result = await h.useCase.execute({ tenantId: TENANT_A, variantId: V1 });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect((result.error as ValidationError).fields.map((f) => f.field)).toEqual(["productId"]);
    const blank = await h.useCase.execute({ tenantId: TENANT_A, productId: " " });
    expect(blank.ok).toBe(false);
  });

  it("first defaults to 50 and clamps to 100", async () => {
    const h = build();
    for (let i = 0; i < 120; i += 1) await h.record({}, minute(i));
    const defaulted = await h.list({ tenantId: TENANT_A });
    expect(defaulted.items).toHaveLength(50);
    expect(defaulted.pageInfo.hasNextPage).toBe(true);
    const clamped = await h.list({ tenantId: TENANT_A, first: 500 });
    expect(clamped.items).toHaveLength(100);
    const floored = await h.list({ tenantId: TENANT_A, first: 0 });
    expect(floored.items).toHaveLength(1);
  });

  it("a one-variant drawer (soleVariantId = variantId) also returns earlier null-variant entries of that product's legacy items and no null rows of other items", async () => {
    const h = build();
    // P1's legacy product-level row (item 1) at W1; an earlier history entry of it has no variant
    await h.app.seed(1, { productId: P1, warehouseId: W1, variantId: null }, 5);
    // another product's legacy row, and a legacy row of P1 that an exact row now shadows at W2
    await h.app.seed(2, { productId: P3, warehouseId: W1, variantId: null }, 5);
    await h.app.seed(3, { productId: P1, warehouseId: W2, variantId: V1 }, 5);
    await h.app.seed(4, { productId: P1, warehouseId: W2, variantId: null }, 5);
    const earlierLegacy = await h.record({ itemId: itemId(1), variantRef: null }, minute(0));
    const exact = await h.record({ itemId: itemId(3), variantRef: V1, warehouseId: W2 }, minute(1));
    await h.record({ itemId: itemId(2), productRef: P3, variantRef: null }, minute(2));
    await h.record({ itemId: itemId(4), variantRef: null, warehouseId: W2 }, minute(3));
    const viaLegacy = await h.record({ itemId: itemId(1), variantRef: V1 }, minute(4));

    const page = await h.list({
      tenantId: TENANT_A,
      productId: P1,
      variantId: V1,
      soleVariantId: V1,
    });
    expect(page.items.map((entry) => entry.id)).toEqual([viaLegacy, exact, earlierLegacy]);

    // without the sole-variant hint the null entries are not attributed
    const strict = await h.list({ tenantId: TENANT_A, productId: P1, variantId: V1 });
    expect(strict.items.map((entry) => entry.id)).toEqual([viaLegacy, exact]);
  });

  it("a multi-variant product (soleVariantId null) never allocates null-variant history to a variant", async () => {
    const h = build();
    await h.app.seed(1, { productId: P2, warehouseId: W1, variantId: null }, 5);
    await h.record({ itemId: itemId(1), productRef: P2, variantRef: null }, minute(0));
    const own = await h.record({ itemId: itemId(2), productRef: P2, variantRef: V2A }, minute(1));
    for (const soleVariantId of [null, undefined, V2B] as const) {
      const page = await h.list({
        tenantId: TENANT_A,
        productId: P2,
        variantId: V2A,
        ...(soleVariantId === undefined ? {} : { soleVariantId }),
      });
      expect(page.items.map((entry) => entry.id)).toEqual([own]);
    }
    // a productId-only (no variant) listing is the product's whole history, null entries included
    const whole = await h.list({ tenantId: TENANT_A, productId: P2 });
    expect(whole.items).toHaveLength(2);
  });

  it("tenant isolation", async () => {
    const h = build();
    await h.record({ tenantId: TENANT_B }, minute(0));
    const mine = await h.record({}, minute(1));
    const seenByA = await h.list({ tenantId: TENANT_A });
    expect(seenByA.items.map((entry) => entry.id)).toEqual([mine]);
    const seenByB = await h.list({ tenantId: TENANT_B });
    expect(seenByB.items).toHaveLength(1);
    expect(seenByB.items[0]?.tenantId).toBe(TENANT_B);
  });
});
