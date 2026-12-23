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

  describe("order_shipment rows (includeOrderShipments opt-in)", () => {
    const shipment = (n: number): Partial<InventoryAdjustmentAppend> => ({
      kind: "order_shipment",
      delta: -1,
      actorId: null,
      itemId: itemId(10 + n),
      orderRef: fid(0x401),
      fulfillmentOrderId: fid(0x500 + n),
    });

    it("a mixed page: default and includeOrderShipments=false list the staff rows only; the opt-in lists every row, system actor null", async () => {
      const h = build();
      const staffOld = await h.record({}, minute(0));
      const system = await h.record(shipment(1), minute(1));
      const staffNew = await h.record({}, minute(2));
      const byDefault = await h.list({ tenantId: TENANT_A });
      expect(byDefault.items.map((entry) => entry.id)).toEqual([staffNew, staffOld]);
      const off = await h.list({ tenantId: TENANT_A, includeOrderShipments: false });
      expect(off.items.map((entry) => entry.id)).toEqual([staffNew, staffOld]);
      const on = await h.list({ tenantId: TENANT_A, includeOrderShipments: true });
      expect(on.items.map((entry) => entry.id)).toEqual([staffNew, system, staffOld]);
      expect(on.items[1]).toMatchObject({
        kind: "order_shipment",
        actorId: null,
        reason: "correction",
        orderRef: fid(0x401),
        fulfillmentOrderId: fid(0x501),
      });
    });

    it("pagination is unaffected by the excluded rows: pages of 2 walk every staff row exactly once, with no short or empty page", async () => {
      const h = build();
      const staff: string[] = [];
      // 5 staff rows interleaved with 6 system rows; the newest rows are system rows
      for (let i = 0; i < 5; i += 1) {
        staff.unshift(await h.record({}, minute(i * 2)));
        await h.record(shipment(i + 1), minute(i * 2 + 1));
      }
      await h.record(shipment(6), minute(20));
      const seen: string[] = [];
      let after: string | undefined;
      const sizes: number[] = [];
      for (let guard = 0; guard < 10; guard += 1) {
        const page = await h.list({ tenantId: TENANT_A, first: 2, ...(after ? { after } : {}) });
        sizes.push(page.items.length);
        seen.push(...page.items.map((entry) => entry.id));
        if (!page.pageInfo.hasNextPage) break;
        after = page.pageInfo.endCursor ?? undefined;
      }
      expect(seen).toEqual(staff);
      expect(sizes).toEqual([2, 2, 1]);

      const all: string[] = [];
      let cursor: string | undefined;
      for (let guard = 0; guard < 10; guard += 1) {
        const page = await h.list({
          tenantId: TENANT_A,
          first: 4,
          includeOrderShipments: true,
          ...(cursor ? { after: cursor } : {}),
        });
        all.push(...page.items.map((entry) => entry.id));
        if (!page.pageInfo.hasNextPage) break;
        cursor = page.pageInfo.endCursor ?? undefined;
      }
      expect(all).toHaveLength(11);
    });

    it("a page whose newest rows are all system rows is still a FULL page of staff rows (hasNextPage reflects staff rows only)", async () => {
      const h = build();
      const a = await h.record({}, minute(0));
      const b = await h.record({}, minute(1));
      for (let n = 1; n <= 4; n += 1) await h.record(shipment(n), minute(1 + n));
      const page = await h.list({ tenantId: TENANT_A, first: 2 });
      expect(page.items.map((entry) => entry.id)).toEqual([b, a]);
      expect(page.pageInfo.hasNextPage).toBe(false);
    });

    it("tenant isolation holds for the opt-in too", async () => {
      const h = build();
      await h.record({ ...shipment(1), tenantId: TENANT_B }, minute(0));
      const mine = await h.record(shipment(2), minute(1));
      const seen = await h.list({ tenantId: TENANT_A, includeOrderShipments: true });
      expect(seen.items.map((entry) => entry.id)).toEqual([mine]);
    });
  });

  describe("order_return rows (includeOrderReturns opt-in, independent of includeOrderShipments)", () => {
    const shipment = (n: number): Partial<InventoryAdjustmentAppend> => ({
      kind: "order_shipment",
      delta: -1,
      actorId: null,
      itemId: itemId(10 + n),
      orderRef: fid(0x401),
      fulfillmentOrderId: fid(0x500 + n),
    });
    const restock = (n: number): Partial<InventoryAdjustmentAppend> => ({
      kind: "order_return",
      reason: "return_restock",
      delta: 2,
      actorId: "staff-7",
      itemId: itemId(20 + n),
      orderRef: fid(0x401),
      returnRequestId: fid(0x600 + n),
    });

    it("the four flag combinations over a mixed page: each flag admits only its own kind, the real actor is kept", async () => {
      const h = build();
      const staff = await h.record({}, minute(0));
      const ship = await h.record(shipment(1), minute(1));
      const ret = await h.record(restock(1), minute(2));
      const ids = async (flags: {
        includeOrderShipments?: boolean;
        includeOrderReturns?: boolean;
      }) => (await h.list({ tenantId: TENANT_A, ...flags })).items.map((entry) => entry.id);
      expect(await ids({})).toEqual([staff]);
      expect(await ids({ includeOrderShipments: true })).toEqual([ship, staff]);
      expect(await ids({ includeOrderReturns: true })).toEqual([ret, staff]);
      expect(await ids({ includeOrderShipments: true, includeOrderReturns: true })).toEqual([
        ret,
        ship,
        staff,
      ]);
      expect(await ids({ includeOrderShipments: false, includeOrderReturns: false })).toEqual([
        staff,
      ]);
      const both = await h.list({
        tenantId: TENANT_A,
        includeOrderShipments: true,
        includeOrderReturns: true,
      });
      expect(both.items[0]).toMatchObject({
        kind: "order_return",
        actorId: "staff-7",
        reason: "return_restock",
        orderRef: fid(0x401),
        returnRequestId: fid(0x601),
      });
    });

    it("the flag reaches the log query only when exactly true (false/absent keep the exclusion)", async () => {
      const calls: unknown[] = [];
      const app = buildStockApp();
      const log = new InMemoryInventoryAdjustmentLog({ clock: { now: () => FIXED_NOW } });
      const spy = {
        ...log,
        list: (query: unknown, tenantId: string) => {
          calls.push(query);
          return log.list(query as never, tenantId);
        },
      } as unknown as InMemoryInventoryAdjustmentLog;
      const useCase = new ListInventoryAdjustments({ adjustments: spy, items: app.items });
      await useCase.execute({ tenantId: TENANT_A });
      await useCase.execute({ tenantId: TENANT_A, includeOrderReturns: false });
      await useCase.execute({ tenantId: TENANT_A, includeOrderReturns: true });
      await useCase.execute({
        tenantId: TENANT_A,
        includeOrderShipments: true,
        includeOrderReturns: false,
      });
      expect(calls.map((call) => Object.keys(call as object).sort())).toEqual([
        ["first"],
        ["first"],
        ["first", "includeOrderReturns"],
        ["first", "includeOrderShipments"],
      ]);
      expect(calls[2]).toMatchObject({ includeOrderReturns: true });
    });

    it("pages of 2 over mixed cursors walk every visible row exactly once with each opt-in", async () => {
      const h = build();
      const staff: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        staff.unshift(await h.record({}, minute(i * 3)));
        await h.record(shipment(i + 1), minute(i * 3 + 1));
        await h.record(restock(i + 1), minute(i * 3 + 2));
      }
      await h.record(restock(9), minute(40));
      const walk = async (flags: {
        includeOrderShipments?: boolean;
        includeOrderReturns?: boolean;
      }) => {
        const seen: string[] = [];
        let after: string | undefined;
        for (let guard = 0; guard < 20; guard += 1) {
          const page = await h.list({
            tenantId: TENANT_A,
            first: 2,
            ...flags,
            ...(after ? { after } : {}),
          });
          seen.push(...page.items.map((entry) => entry.id));
          if (!page.pageInfo.hasNextPage) break;
          after = page.pageInfo.endCursor ?? undefined;
        }
        return seen;
      };
      expect(await walk({})).toEqual(staff);
      expect(await walk({ includeOrderShipments: true })).toHaveLength(8);
      expect(await walk({ includeOrderReturns: true })).toHaveLength(9);
      expect(await walk({ includeOrderShipments: true, includeOrderReturns: true })).toHaveLength(
        13,
      );
    });

    it("tenant isolation holds for the returns opt-in", async () => {
      const h = build();
      await h.record({ ...restock(1), tenantId: TENANT_B }, minute(0));
      const mine = await h.record(restock(2), minute(1));
      const seen = await h.list({ tenantId: TENANT_A, includeOrderReturns: true });
      expect(seen.items.map((entry) => entry.id)).toEqual([mine]);
    });
  });
});
