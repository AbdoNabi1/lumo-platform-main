import { beforeEach, describe, expect, it } from "vitest";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { NotFoundError, ValidationError } from "@platform/utils";
import { wireInventory } from "../composition";
import { buildReadsApp, type ReadsApp } from "../testing/stock-reads";
import {
  fid,
  itemId,
  P1,
  P2,
  P3,
  P4,
  P5,
  TENANT_A,
  TENANT_B,
  V1,
  V2A,
  V2B,
  V2C,
  V3A,
  V3B,
  V4,
  V5,
  W1,
  W2,
  W3,
} from "../testing/stock-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

async function world(): Promise<ReadsApp> {
  const app = buildReadsApp();
  await app.registerWarehouse(W1, "Main");
  await app.registerWarehouse(W2, "Second");
  await app.registerWarehouse(W3, "Closed", { active: false });
  app.catalog.add(
    { id: P1, title: "Blue Mug", variants: [{ id: V1, sku: "MUG-1" }] },
    {
      id: P2,
      title: "Shirt",
      variants: [
        { id: V2A, sku: "SHIRT-S", variantTitle: "S" },
        { id: V2B, sku: "SHIRT-M", variantTitle: "M", barcode: "Code-BLUE-7" },
        { id: V2C, sku: "SHIRT-L", variantTitle: "L", tracksInventory: false },
      ],
    },
    {
      id: P3,
      title: "Poster",
      variants: [
        { id: V3A, sku: "POSTER-A" },
        { id: V3B, sku: "POSTER-B" },
      ],
    },
    { id: P4, title: "Plate", variants: [{ id: V4, sku: "PLATE-1" }] },
    { id: P5, title: "Gift card", variants: [{ id: V5, sku: "GIFT-1", tracksInventory: false }] },
  );
  return app;
}

async function levels(app: ReadsApp, input: Parameters<ReadsApp["listLevels"]["execute"]>[0]) {
  const result = await app.listLevels.execute(input);
  if (!result.ok) throw result.error;
  return result.value;
}

describe("ListStockLevels", () => {
  it("120 variants, first 50: 50 rows + hasNextPage; after → next 50 with no overlap; last page 20", async () => {
    const app = buildReadsApp();
    await app.registerWarehouse(W1, "Main");
    for (let p = 0; p < 40; p += 1) {
      app.catalog.add({
        id: fid(0x900 + p),
        title: `Product ${p}`,
        variants: [0, 1, 2].map((v) => ({ id: fid(0x1000 + p * 3 + v), sku: `SKU-${p}-${v}` })),
      });
    }
    const page1 = await levels(app, { tenantId: TENANT_A, first: 50 });
    expect(page1.items).toHaveLength(50);
    expect(page1.pageInfo.hasNextPage).toBe(true);
    expect(page1.pageInfo.endCursor).toBe(page1.items[49]?.variantId);
    const page2 = await levels(app, {
      tenantId: TENANT_A,
      first: 50,
      after: page1.pageInfo.endCursor!,
    });
    expect(page2.items).toHaveLength(50);
    const page3 = await levels(app, {
      tenantId: TENANT_A,
      first: 50,
      after: page2.pageInfo.endCursor!,
    });
    expect(page3.items).toHaveLength(20);
    expect(page3.pageInfo.hasNextPage).toBe(false);
    const ids = [...page1.items, ...page2.items, ...page3.items].map((row) => row.variantId);
    expect(new Set(ids).size).toBe(120);
  });

  it("after not a UUID → 422 field after", async () => {
    const app = await world();
    const result = await app.listLevels.execute({ tenantId: TENANT_A, after: "nope" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(ValidationError);
    expect((result.error as ValidationError).fields.map((f) => f.field)).toEqual(["after"]);
    expect(app.catalog.calls).toHaveLength(0);
  });

  it("query 'blue' matches product name, variant sku and barcode", async () => {
    const app = await world();
    app.catalog.add({
      id: fid(6),
      title: "Plain",
      variants: [{ id: fid(0x61), sku: "PLAIN-BLUE" }],
    });
    const page = await levels(app, { tenantId: TENANT_A, query: "blue" });
    expect(page.items.map((row) => row.variantId)).toEqual([V1, V2B, fid(0x61)]);
  });

  it("query for variant 2 of 3 still decides sole/multi from the FULL variant set", async () => {
    const app = await world();
    // a legacy product-level row of the 3-variant shirt: it must stay unassigned although only V2B matched
    await app.seed(1, { productId: P2, warehouseId: W1, variantId: null }, 9);
    const narrow = await levels(app, { tenantId: TENANT_A, query: "shirt-m" });
    expect(narrow.items.map((row) => row.variantId)).toEqual([V2B]);
    expect(narrow.items[0]?.levels).toEqual([]);
    expect(narrow.items[0]?.totals).toEqual({ onHand: 0, reserved: 0, available: 0 });
    expect(narrow.unassignedLevels.map((row) => row.itemId)).toEqual([itemId(1)]);
  });

  it("a legacy row of a one-variant product appears under that variant's levels", async () => {
    const app = await world();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: null }, 7, 2);
    const page = await levels(app, { tenantId: TENANT_A, query: "mug-1" });
    expect(page.items[0]?.levels).toEqual([
      { itemId: itemId(1), warehouseId: W1, onHand: 7, reserved: 2, available: 5 },
    ]);
    expect(page.items[0]?.totals).toEqual({ onHand: 7, reserved: 2, available: 5 });
    expect(page.unassignedLevels).toEqual([]);
  });

  it("two locations → two cells; warehouseId filter → one location; a variant with no row there has levels []", async () => {
    const app = await world();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 4);
    await app.seed(2, { productId: P1, warehouseId: W2, variantId: V1 }, 6, 1);
    const both = await levels(app, { tenantId: TENANT_A, query: "mug-1" });
    expect(both.items[0]?.levels.map((cell) => cell.warehouseId)).toEqual([W1, W2]);
    expect(both.items[0]?.totals).toEqual({ onHand: 10, reserved: 1, available: 9 });

    const onlyW2 = await levels(app, { tenantId: TENANT_A, query: "mug-1", warehouseId: W2 });
    expect(onlyW2.items[0]?.levels.map((cell) => cell.warehouseId)).toEqual([W2]);
    expect(onlyW2.items[0]?.totals).toEqual({ onHand: 6, reserved: 1, available: 5 });

    const none = await levels(app, { tenantId: TENANT_A, query: "poster-a", warehouseId: W2 });
    expect(none.items[0]?.levels).toEqual([]);
    expect(none.items[0]?.totals).toEqual({ onHand: 0, reserved: 0, available: 0 });
    expect(both.locations).toEqual([
      { id: W1, name: "Main", status: "active" },
      { id: W2, name: "Second", status: "active" },
      { id: W3, name: "Closed", status: "inactive" },
    ]);
  });

  it("totals sum only ACTIVE in-scope locations (inactive excluded); an inactive chosen location is readable with zero totals", async () => {
    const app = await world();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 5);
    await app.seed(2, { productId: P1, warehouseId: W3, variantId: V1 }, 50);
    const all = await levels(app, { tenantId: TENANT_A, query: "mug-1" });
    expect(all.items[0]?.levels).toHaveLength(2);
    expect(all.items[0]?.totals).toEqual({ onHand: 5, reserved: 0, available: 5 });

    const inactive = await levels(app, { tenantId: TENANT_A, query: "mug-1", warehouseId: W3 });
    expect(inactive.items[0]?.levels.map((cell) => cell.onHand)).toEqual([50]);
    expect(inactive.items[0]?.totals).toEqual({ onHand: 0, reserved: 0, available: 0 });
  });

  it("tracked=false returns only untracked; untracked row has levels [] and totals null", async () => {
    const app = await world();
    await app.seed(1, { productId: P5, warehouseId: W1, variantId: V5 }, 3);
    const untracked = await levels(app, { tenantId: TENANT_A, tracked: false });
    expect(untracked.items.map((row) => row.variantId)).toEqual([V2C, V5]);
    for (const row of untracked.items) {
      expect(row.tracksInventory).toBe(false);
      expect(row.levels).toEqual([]);
      expect(row.totals).toBeNull();
    }
    const tracked = await levels(app, { tenantId: TENANT_A, tracked: true });
    expect(tracked.items.every((row) => row.tracksInventory)).toBe(true);
    expect(tracked.items.map((row) => row.variantId)).not.toContain(V5);
  });

  it("exact rows of untracked variants never enter a tracked total", async () => {
    const app = await world();
    await app.seed(1, { productId: P2, warehouseId: W1, variantId: V2A }, 4);
    await app.seed(2, { productId: P2, warehouseId: W1, variantId: V2C }, 99);
    const page = await levels(app, { tenantId: TENANT_A, query: "shirt" });
    const byId = new Map(page.items.map((row) => [row.variantId, row]));
    expect(byId.get(V2A)?.totals).toEqual({ onHand: 4, reserved: 0, available: 4 });
    expect(byId.get(V2B)?.totals).toEqual({ onHand: 0, reserved: 0, available: 0 });
    expect(byId.get(V2C)?.totals).toBeNull();
    expect(byId.get(V2C)?.levels).toEqual([]);
    expect(page.unassignedLevels).toEqual([]);
  });

  it("multi-variant product with only a null row: no variant row shows it, unassignedLevels carries it once, regardless of query match and paging", async () => {
    const app = await world();
    await app.seed(1, { productId: P3, warehouseId: W1, variantId: null }, 8, 3);
    const all = await levels(app, { tenantId: TENANT_A, query: "poster" });
    expect(all.items.map((row) => row.variantId)).toEqual([V3A, V3B]);
    for (const row of all.items) {
      expect(row.levels).toEqual([]);
      expect(row.totals).toEqual({ onHand: 0, reserved: 0, available: 0 });
    }
    expect(all.unassignedLevels).toEqual([
      { itemId: itemId(1), productId: P3, warehouseId: W1, onHand: 8, reserved: 3, available: 5 },
    ]);

    // a one-row page that matches only one of the two variants still reports it, once
    const first = await levels(app, { tenantId: TENANT_A, query: "poster", first: 1 });
    expect(first.items.map((row) => row.variantId)).toEqual([V3A]);
    expect(first.unassignedLevels.map((row) => row.itemId)).toEqual([itemId(1)]);
    const second = await levels(app, {
      tenantId: TENANT_A,
      query: "poster",
      first: 1,
      after: first.pageInfo.endCursor!,
    });
    expect(second.items.map((row) => row.variantId)).toEqual([V3B]);
    // C13: the same physical row repeats on the next page, but never twice within one page
    expect(second.unassignedLevels.map((row) => row.itemId)).toEqual([itemId(1)]);

    const unmatched = await levels(app, { tenantId: TENANT_A, query: "poster-b" });
    expect(unmatched.unassignedLevels.map((row) => row.itemId)).toEqual([itemId(1)]);
  });

  it("exact + legacy: the legacy amount is never added to the exact level and is reported unassigned", async () => {
    const app = await world();
    await app.seed(1, { productId: P4, warehouseId: W1, variantId: V4 }, 10, 2);
    await app.seed(2, { productId: P4, warehouseId: W1, variantId: null }, 100);
    const page = await levels(app, { tenantId: TENANT_A, query: "plate-1" });
    expect(page.items[0]?.levels).toEqual([
      { itemId: itemId(1), warehouseId: W1, onHand: 10, reserved: 2, available: 8 },
    ]);
    expect(page.items[0]?.totals).toEqual({ onHand: 10, reserved: 2, available: 8 });
    expect(page.unassignedLevels.map((row) => row.itemId)).toEqual([itemId(2)]);
  });

  it("each itemId appears exactly once across levels ∪ unassignedLevels on a page", async () => {
    const app = await world();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: null }, 1);
    await app.seed(2, { productId: P2, warehouseId: W1, variantId: V2A }, 2);
    await app.seed(3, { productId: P2, warehouseId: W2, variantId: null }, 3);
    await app.seed(4, { productId: P3, warehouseId: W1, variantId: null }, 4);
    await app.seed(5, { productId: P4, warehouseId: W1, variantId: V4 }, 5);
    await app.seed(6, { productId: P4, warehouseId: W1, variantId: null }, 6);
    const page = await levels(app, { tenantId: TENANT_A });
    const seen = [
      ...page.items.flatMap((row) => row.levels.map((cell) => cell.itemId)),
      ...page.unassignedLevels.map((row) => row.itemId),
    ];
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5, 6].map(itemId).sort());
    expect(new Set(seen).size).toBe(seen.length);
  });

  it("unknown warehouseId → 404", async () => {
    const app = await world();
    const result = await app.listLevels.execute({ tenantId: TENANT_A, warehouseId: fid(0x999) });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(NotFoundError);
    expect(app.catalog.calls).toHaveLength(0);
  });

  it("tenant A never sees tenant B's variants or rows", async () => {
    const app = await world();
    await app.registerWarehouse(fid(0x104), "B main", { tenantId: TENANT_B });
    app.catalog.add({
      id: fid(7),
      tenantId: TENANT_B,
      title: "Theirs",
      variants: [{ id: fid(0x71), sku: "THEIRS" }],
    });
    await app.seed(
      1,
      { productId: fid(7), warehouseId: fid(0x104), variantId: fid(0x71) },
      5,
      0,
      TENANT_B,
    );
    await app.seed(2, { productId: P1, warehouseId: W1, variantId: V1 }, 3);
    const seenByA = await levels(app, { tenantId: TENANT_A });
    expect(seenByA.items.map((row) => row.variantId)).not.toContain(fid(0x71));
    expect(seenByA.locations.map((l) => l.id)).not.toContain(fid(0x104));
    expect(seenByA.items.find((row) => row.variantId === V1)?.totals?.onHand).toBe(3);
    const seenByB = await levels(app, { tenantId: TENANT_B });
    expect(seenByB.items.map((row) => row.variantId)).toEqual([fid(0x71)]);
    expect(seenByB.items[0]?.totals?.onHand).toBe(5);
  });

  it("one findLevels call and one warehouses.list call per page (spy)", async () => {
    const app = await world();
    await app.seed(1, { productId: P1, warehouseId: W1, variantId: V1 }, 1);
    await app.seed(2, { productId: P2, warehouseId: W1, variantId: V2A }, 1);
    await levels(app, { tenantId: TENANT_A });
    expect(app.spies).toEqual({ findLevels: 1, warehouseList: 1 });
    expect(app.catalog.calls).toHaveLength(1);
    // an empty page reads no stock at all
    await levels(app, { tenantId: TENANT_A, query: "no such thing" });
    expect(app.spies).toEqual({ findLevels: 1, warehouseList: 2 });
  });

  it("an unwired catalog source fails loud through the controller composition, never silently empty", async () => {
    const wired = wireInventory({
      serializer: new InMemoryEventSerializer(),
      idGenerator: { generate: () => fid(0x800) },
      clock: { now: () => new Date("2026-12-02T10:00:00.000Z") },
    });
    await expect(wired.inventory.listStockLevels({ tenantId: TENANT_A })).rejects.toThrow(
      /not wired/,
    );
  });
});
