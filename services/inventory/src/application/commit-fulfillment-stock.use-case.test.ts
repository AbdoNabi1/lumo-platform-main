import { ConcurrencyError, ValidationError } from "@platform/utils";
import { beforeEach, describe, expect, it } from "vitest";
import { buildCommitApp } from "../testing/commit-app";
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
  V3A,
  V3B,
  W1,
  W2,
} from "../testing/stock-fixtures";
import {
  CommitFulfillmentStock,
  type CommitFulfillmentStockInput,
} from "./commit-fulfillment-stock.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

const ORDER = fid(0x700);
const OTHER_ORDER = fid(0x701);
const F1 = fid(0x801);
const F2 = fid(0x802);

function input(
  lines: CommitFulfillmentStockInput["lines"],
  extra: Partial<CommitFulfillmentStockInput> = {},
): CommitFulfillmentStockInput {
  return { tenantId: TENANT_A, fulfillmentOrderId: F1, orderRef: ORDER, lines, ...extra };
}

const line = (lineRef: string, productId: string, quantity: number, variantId?: string) => ({
  lineRef,
  productId,
  quantity,
  ...(variantId !== undefined ? { variantId } : {}),
});

/** Unwraps an `ok` Result (the failure message names the error). */
function value<T>(result: { ok: true; value: T } | { ok: false; error: Error }): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.error.message}`);
  return result.value;
}

describe("CommitFulfillmentStock — resolution cases", () => {
  it("commits a variant line against its exact row: stock, ledger row and event", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 3 },
    ]);

    const result = value(await t.commit.executeIn(input([line("l0", P1, 3, V1)]), undefined));

    expect(result.outcomes).toEqual([
      {
        lineRef: "l0",
        productId: P1,
        variantId: V1,
        requested: 3,
        committed: 3,
        uncommitted: 0,
        reason: "committed",
        itemId: id,
      },
    ]);
    expect(result.rows).toEqual([
      { itemId: id, warehouseId: W1, delta: -3, onHandAfter: 7, reservedAfter: 0 },
    ]);
    const stored = await t.row(id);
    expect(stored?.stockLevel.onHand).toBe(7);
    expect(stored?.stockLevel.reserved).toBe(0);
    expect(stored?.reservations).toHaveLength(0);
    expect(await t.shipments()).toMatchObject([
      {
        itemId: id,
        productRef: P1,
        variantRef: V1,
        warehouseId: W1,
        kind: "order_shipment",
        reason: "correction",
        delta: -3,
        onHandAfter: 7,
        reservedAfter: 0,
        actorId: null,
        note: null,
        orderRef: ORDER,
        fulfillmentOrderId: F1,
      },
    ]);
    expect(t.app.outboxStore.snapshot()).toHaveLength(1);
  });

  it("product-only line with one reservation and one order identity commits", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 5, [
      { reference: ORDER, quantity: 2 },
    ]);

    const result = value(
      await t.commit.executeIn(
        input([line("l0", P1, 2)], { orderLineIdentities: [{ productId: P1, variantId: V1 }] }),
        undefined,
      ),
    );

    expect(result.outcomes[0]).toMatchObject({ reason: "committed", committed: 2, itemId: id });
    // the ledger records the effective variant (the order's sole identity), not a guess
    expect((await t.shipments())[0]?.variantRef).toBe(V1);
  });

  it("product-only line when the order holds two variants of the product is ambiguous_variant", async () => {
    const t = buildCommitApp();
    const a = await t.seedRow(1, { productId: P2, warehouseId: W1, variantId: V2A }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);
    await t.seedRow(2, { productId: P2, warehouseId: W1, variantId: V2B }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);

    const result = value(
      await t.commit.executeIn(
        input([line("l0", P2, 2)], {
          orderLineIdentities: [
            { productId: P2, variantId: V2A },
            { productId: P2, variantId: V2B },
          ],
        }),
        undefined,
      ),
    );

    expect(result.outcomes[0]).toMatchObject({
      reason: "ambiguous_variant",
      committed: 0,
      uncommitted: 2,
      itemId: null,
    });
    expect(result.rows).toEqual([]);
    expect((await t.row(a))?.stockLevel.onHand).toBe(10);
    expect(await t.shipments()).toEqual([]);
  });

  it("untracked sibling: order has variants A and B, only A reserved, line without variant → ambiguous, A untouched", async () => {
    const t = buildCommitApp();
    const a = await t.seedRow(1, { productId: P3, warehouseId: W1, variantId: V3A }, 10, [
      { reference: ORDER, quantity: 4 },
    ]);

    const result = value(
      await t.commit.executeIn(
        input([line("l0", P3, 4)], {
          orderLineIdentities: [
            { productId: P3, variantId: V3A },
            { productId: P3, variantId: V3B },
          ],
        }),
        undefined,
      ),
    );

    expect(result.outcomes[0]).toMatchObject({ reason: "ambiguous_variant", uncommitted: 4 });
    const stored = await t.row(a);
    expect([stored?.stockLevel.onHand, stored?.stockLevel.reserved]).toEqual([10, 4]);
    expect(await t.shipments()).toEqual([]);
    expect(t.saveCount()).toBe(0);
  });

  it("exact row without this order's reservation while a legacy row HAS it → not_reserved (no fall-through)", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: OTHER_ORDER, quantity: 2 },
    ]);
    const legacy = await t.seedRow(2, { productId: P1, warehouseId: W1, variantId: null }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);

    const result = value(await t.commit.executeIn(input([line("l0", P1, 2, V1)]), undefined));

    expect(result.outcomes[0]).toMatchObject({
      reason: "not_reserved",
      committed: 0,
      uncommitted: 2,
    });
    expect((await t.row(legacy))?.stockLevel.reserved).toBe(2);
    expect(await t.shipments()).toEqual([]);
  });

  it("a sole legacy null-variant row serves a variant-bearing line; the ledger records the requested variant", async () => {
    const t = buildCommitApp();
    const legacy = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: null }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);

    const result = value(await t.commit.executeIn(input([line("l0", P1, 2, V1)]), undefined));

    expect(result.outcomes[0]).toMatchObject({ reason: "committed", itemId: legacy });
    const [entry] = await t.shipments();
    expect(entry?.variantRef).toBe(V1);
    expect(entry?.itemId).toBe(legacy);
  });

  it("two candidate locations for one variant → ambiguous_variant, nothing multiplied", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);
    await t.seedRow(2, { productId: P1, warehouseId: W2, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);

    const result = value(await t.commit.executeIn(input([line("l0", P1, 2, V1)]), undefined));

    expect(result.outcomes[0]).toMatchObject({ reason: "ambiguous_variant", committed: 0 });
    expect(await t.shipments()).toEqual([]);
  });

  it("a line whose product has no row at all is not_reserved", async () => {
    const t = buildCommitApp();
    const result = value(await t.commit.executeIn(input([line("l0", P1, 1, V1)]), undefined));
    expect(result.outcomes[0]).toMatchObject({ reason: "not_reserved", itemId: null });
    expect(result.rows).toEqual([]);
  });

  it("leaves other orders' reservations on the row untouched", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: OTHER_ORDER, quantity: 3 },
      { reference: ORDER, quantity: 2 },
    ]);

    await t.commit.executeIn(input([line("l0", P1, 2, V1)]), undefined);

    const stored = await t.row(id);
    expect(stored?.stockLevel.onHand).toBe(8);
    expect(stored?.stockLevel.reserved).toBe(3);
    expect(stored?.reservations.map((r) => [r.reference, r.quantity.value])).toEqual([
      [OTHER_ORDER, 3],
    ]);
  });
});

describe("CommitFulfillmentStock — grouping per physical stock row", () => {
  it("lines 2+3 on one row with reservation 5 → ONE −5 ledger row, one save, one event", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 5 },
    ]);

    const result = value(
      await t.commit.executeIn(input([line("a", P1, 2, V1), line("b", P1, 3, V1)]), undefined),
    );

    expect(await t.shipments()).toHaveLength(1);
    expect((await t.shipments())[0]).toMatchObject({ delta: -5, onHandAfter: 5, reservedAfter: 0 });
    expect(result.rows).toHaveLength(1);
    expect(result.outcomes.map((o) => [o.lineRef, o.committed, o.uncommitted, o.reason])).toEqual([
      ["a", 2, 0, "committed"],
      ["b", 3, 0, "committed"],
    ]);
    expect(t.saveCount()).toBe(1);
    expect(t.claimCount()).toBe(1);
    expect(t.app.outboxStore.snapshot()).toHaveLength(1);
    expect((await t.row(id))?.stockLevel.onHand).toBe(5);
  });

  it("reservation 4 vs lines 2+3 → ONE −4 row, outcomes 2/0 and 2/1 (shortfall), data for the warning", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 4 },
    ]);

    const result = value(
      await t.commit.executeIn(input([line("a", P1, 2, V1), line("b", P1, 3, V1)]), undefined),
    );

    expect((await t.shipments()).map((e) => e.delta)).toEqual([-4]);
    expect(result.outcomes.map((o) => [o.committed, o.uncommitted, o.reason])).toEqual([
      [2, 0, "committed"],
      [2, 1, "shortfall"],
    ]);
    expect(result.outcomes.every((o) => o.itemId !== null)).toBe(true);
  });

  it("an earlier line that consumed the whole reservation leaves a later line committed 0 / shortfall", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);

    const result = value(
      await t.commit.executeIn(input([line("a", P1, 2, V1), line("b", P1, 1, V1)]), undefined),
    );

    expect(result.outcomes.map((o) => [o.committed, o.uncommitted, o.reason])).toEqual([
      [2, 0, "committed"],
      [0, 1, "shortfall"],
    ]);
  });

  it("repeated lines of the same order item (stable line:<index>:<ref> refs) resolve to one stock row and keep their association", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 5 },
    ]);
    const item = fid(0x900);

    const result = value(
      await t.commit.executeIn(
        input([line(`line:0:${item}`, P1, 2, V1), line(`line:1:${item}`, P1, 3, V1)]),
        undefined,
      ),
    );

    expect(await t.shipments()).toHaveLength(1);
    expect(result.outcomes.map((o) => [o.lineRef, o.committed])).toEqual([
      [`line:0:${item}`, 2],
      [`line:1:${item}`, 3],
    ]);
    expect(new Set(result.outcomes.map((o) => o.itemId)).size).toBe(1);
  });

  it("a legacy-row group of one variant records that variant; several rows save in ascending itemId order", async () => {
    const t = buildCommitApp();
    // seeded with descending n so insertion order differs from itemId order
    const second = await t.seedRow(2, { productId: P2, warehouseId: W1, variantId: V2B }, 10, [
      { reference: ORDER, quantity: 1 },
    ]);
    const first = await t.seedRow(1, { productId: P2, warehouseId: W1, variantId: V2A }, 10, [
      { reference: ORDER, quantity: 1 },
    ]);

    const result = value(
      await t.commit.executeIn(input([line("b", P2, 1, V2B), line("a", P2, 1, V2A)]), undefined),
    );

    expect(t.calls.filter((c) => c.startsWith("save:"))).toEqual([
      `save:${first}`,
      `save:${second}`,
    ]);
    expect(result.rows.map((r) => r.itemId)).toEqual([first, second]);
    // outcomes stay in INPUT order
    expect(result.outcomes.map((o) => o.lineRef)).toEqual(["b", "a"]);
  });

  it("claims strictly before saving, once per row", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);
    await t.commit.executeIn(input([line("a", P1, 2, V1)]), undefined);
    expect(t.calls).toEqual([
      "findOrderShipments",
      `findByProduct:${P1}`,
      `claim:${id}`,
      `save:${id}`,
    ]);
  });
});

describe("CommitFulfillmentStock — replay and claims", () => {
  it("replay after the reservation was consumed and deleted → already_committed, zero writes", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 3 },
    ]);
    await t.commit.executeIn(input([line("a", P1, 3, V1)]), undefined);
    const savesBefore = t.saveCount();
    const eventsBefore = t.app.outboxStore.snapshot().length;

    const replay = value(await t.commit.executeIn(input([line("a", P1, 3, V1)]), undefined));

    expect(replay.outcomes[0]).toMatchObject({
      reason: "already_committed",
      committed: 0,
      uncommitted: 0,
    });
    expect(replay.rows).toEqual([]);
    expect(t.saveCount()).toBe(savesBefore);
    expect(t.app.outboxStore.snapshot()).toHaveLength(eventsBefore);
    expect(await t.shipments()).toHaveLength(1);
  });

  it("replay with a surviving remainder (the ledger row exists) → already_committed, remainder untouched", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 5 },
    ]);
    await t.commit.executeIn(input([line("a", P1, 3, V1)]), undefined);

    const replay = value(await t.commit.executeIn(input([line("a", P1, 3, V1)]), undefined));

    expect(replay.outcomes[0]?.reason).toBe("already_committed");
    const stored = await t.row(id);
    expect([stored?.stockLevel.onHand, stored?.stockLevel.reserved]).toEqual([7, 2]);
    expect(stored?.reservations[0]?.quantity.value).toBe(2);
    expect(await t.shipments()).toHaveLength(1);
  });

  it("losing the claim (a concurrent run of the same fulfilment won) → already_committed, no save, no event", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 3 },
    ]);
    t.hooks.claim = () => false;

    const result = value(await t.commit.executeIn(input([line("a", P1, 3, V1)]), undefined));

    expect(result.outcomes[0]).toMatchObject({ reason: "already_committed", committed: 0 });
    expect(result.rows).toEqual([]);
    expect(t.saveCount()).toBe(0);
    expect(t.app.outboxStore.snapshot()).toEqual([]);
    expect((await t.row(id))?.stockLevel.onHand).toBe(10);
  });

  it("two fulfilments of one order sharing a row (3 + 3 vs reservation 5) commit 3 then 2, shortfall 1", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 5 },
    ]);

    const first = value(await t.commit.executeIn(input([line("a", P1, 3, V1)]), undefined));
    const second = value(
      await t.commit.executeIn(
        input([line("a", P1, 3, V1)], { fulfillmentOrderId: F2 }),
        undefined,
      ),
    );

    expect(first.outcomes[0]).toMatchObject({ committed: 3, reason: "committed" });
    expect(second.outcomes[0]).toMatchObject({ committed: 2, uncommitted: 1, reason: "shortfall" });
    const stored = await t.row(id);
    expect([stored?.stockLevel.onHand, stored?.stockLevel.reserved]).toEqual([5, 0]);
    expect((await t.shipments()).map((e) => [e.fulfillmentOrderId, e.delta]).sort()).toEqual([
      [F1, -3],
      [F2, -2],
    ]);
  });
});

describe("CommitFulfillmentStock — failures, rollback and the transaction contract", () => {
  it("a read failure rejects (it is never reported as not_reserved)", async () => {
    const t = buildCommitApp();
    t.hooks.beforeFind = () => {
      throw new Error("read failed");
    };
    await expect(t.commit.executeIn(input([line("a", P1, 1, V1)]), undefined)).rejects.toThrow(
      "read failed",
    );
    expect(await t.shipments()).toEqual([]);
  });

  it("executeIn never opens a transaction and lets a ConcurrencyError escape", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);
    t.hooks.beforeSave = () => {
      throw new ConcurrencyError("modified concurrently");
    };

    await expect(
      t.commit.executeIn(input([line("a", P1, 2, V1)]), undefined),
    ).rejects.toBeInstanceOf(ConcurrencyError);

    expect(t.runs.count).toBe(0);
    expect(t.calls).not.toContain("tx:begin");
  });

  it("executeIn does not take the order lock (the caller holds it)", async () => {
    const locked: string[] = [];
    const t = buildCommitApp({
      lockOrder: (_tx, tenantId, orderRef) => {
        locked.push(`${tenantId}:${orderRef}`);
        return Promise.resolve();
      },
    });
    await t.commit.executeIn(input([line("a", P1, 1, V1)]), undefined);
    expect(locked).toEqual([]);
  });

  it("execute takes the order lock first, inside its own tenant transaction, before any read", async () => {
    const order: string[] = [];
    const t = buildCommitApp({
      lockOrder: (_tx, tenantId, orderRef) => {
        order.push(`lock:${tenantId}:${orderRef}`);
        return Promise.resolve();
      },
    });
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 1 },
    ]);
    const result = await t.commit.execute(input([line("a", P1, 1, V1)]));

    expect(result.ok).toBe(true);
    expect(order).toEqual([`lock:${TENANT_A}:${ORDER}`]);
    expect(t.calls.slice(0, 3)).toEqual(["tx:begin", "findOrderShipments", `findByProduct:${P1}`]);
    expect(t.runs.count).toBe(1);
  });

  it("execute retries the WHOLE attempt on a CAS conflict from fresh reads, rolling back the failed attempt", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 3 },
    ]);
    t.hooks.beforeSave = (_itemId, nth) => {
      // first attempt: claim already inserted, then the save loses the CAS
      if (nth === 1) throw new ConcurrencyError("modified concurrently");
    };

    const result = value(await t.commit.execute(input([line("a", P1, 3, V1)])));

    expect(t.runs.count).toBe(2);
    expect(result.outcomes[0]).toMatchObject({ reason: "committed", committed: 3 });
    // the first attempt's claim was rolled back with its transaction: exactly one ledger row, one decrement
    expect(await t.shipments()).toHaveLength(1);
    expect((await t.row(id))?.stockLevel.onHand).toBe(7);
    expect(t.app.outboxStore.snapshot()).toHaveLength(1);
    expect(t.calls.filter((c) => c.startsWith("findByProduct")).length).toBe(2);
  });

  it("execute retries a lock timeout (55P03) and then succeeds; a lost lock never leaves a claim behind", async () => {
    let tries = 0;
    const t = buildCommitApp({
      lockOrder: () => {
        tries += 1;
        return tries === 1
          ? Promise.reject(
              Object.assign(new Error("Raw query failed"), {
                code: "P2010",
                meta: { code: "55P03" },
              }),
            )
          : Promise.resolve();
      },
    });
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 1 },
    ]);
    const result = value(await t.commit.execute(input([line("a", P1, 1, V1)])));
    expect(result.outcomes[0]?.reason).toBe("committed");
    expect(tries).toBe(2);
    expect(t.runs.count).toBe(2);
  });

  it("execute gives up after the attempt limit and rethrows the conflict", async () => {
    const t = buildCommitApp({ maxAttempts: 3 });
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 1 },
    ]);
    t.hooks.beforeSave = () => {
      throw new ConcurrencyError("always");
    };
    await expect(t.commit.execute(input([line("a", P1, 1, V1)]))).rejects.toBeInstanceOf(
      ConcurrencyError,
    );
    expect(t.runs.count).toBe(3);
    expect(await t.shipments()).toEqual([]);
  });

  it("an unrelated failure of the claim (not the shipment key) throws, is not retried and leaves stock untouched", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);
    t.hooks.claim = () => {
      throw new Error(
        'duplicate key value violates unique constraint "inventory_adjustments_pkey"',
      );
    };

    await expect(t.commit.execute(input([line("a", P1, 2, V1)]))).rejects.toThrow(
      "inventory_adjustments_pkey",
    );

    expect(t.runs.count).toBe(1);
    expect(t.saveCount()).toBe(0);
    expect((await t.row(id))?.stockLevel.onHand).toBe(10);
  });

  it("a reused history-row id from another shipment collides on the primary key and throws instead of reading as already_committed", async () => {
    const t = buildCommitApp();
    // both claims draw the SAME history-row id, so the second (another fulfilment and item) collides on the PK
    const fixed = new CommitFulfillmentStock({
      ...t.app.deps,
      newHistoryId: () => fid(0x3ff),
    });
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);
    await t.seedRow(2, { productId: P2, warehouseId: W1, variantId: V2A }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);
    const first = await fixed.execute(input([line("a", P1, 2, V1)]));
    expect(first.ok).toBe(true);
    await expect(
      fixed.execute(input([line("a", P2, 2, V2A)], { fulfillmentOrderId: F2 })),
    ).rejects.toThrow("already exists");
    expect(await t.shipments()).toHaveLength(1);
  });

  it("a failure on the second group's save rolls back the first group's save, claim and events", async () => {
    const t = buildCommitApp({ maxAttempts: 1 });
    const first = await t.seedRow(1, { productId: P2, warehouseId: W1, variantId: V2A }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);
    const second = await t.seedRow(2, { productId: P2, warehouseId: W1, variantId: V2B }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);
    t.hooks.beforeSave = (_itemId, nth) => {
      if (nth === 2) throw new Error("second save failed");
    };

    await expect(
      t.commit.execute(input([line("a", P2, 2, V2A), line("b", P2, 2, V2B)])),
    ).rejects.toThrow("second save failed");

    expect((await t.row(first))?.stockLevel.onHand).toBe(10);
    expect((await t.row(first))?.reservations).toHaveLength(1);
    expect((await t.row(second))?.stockLevel.onHand).toBe(10);
    expect(await t.shipments()).toEqual([]);
    expect(t.app.outboxStore.snapshot()).toEqual([]);
  });

  it("executeIn inside a caller transaction that then throws leaves nothing behind", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);

    await expect(
      t.app.tenantUnitOfWork.run(TENANT_A, async (tx) => {
        const done = await t.commit.executeIn(input([line("a", P1, 2, V1)]), tx);
        expect(done.ok).toBe(true);
        throw new Error("inbox marker failed");
      }),
    ).rejects.toThrow("inbox marker failed");

    expect((await t.row(id))?.stockLevel.onHand).toBe(10);
    expect(await t.shipments()).toEqual([]);
    expect(t.app.outboxStore.snapshot()).toEqual([]);
  });

  it("is tenant-scoped: another tenant's stock and ledger are never read or written", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(
      1,
      { productId: P1, warehouseId: W1, variantId: V1 },
      10,
      [{ reference: ORDER, quantity: 2 }],
      TENANT_B,
    );

    const result = value(await t.commit.executeIn(input([line("a", P1, 2, V1)]), undefined));

    expect(result.outcomes[0]?.reason).toBe("not_reserved");
    expect((await t.row(id, TENANT_B))?.stockLevel.onHand).toBe(10);
    expect(await t.shipments(TENANT_B)).toEqual([]);
  });
});

describe("CommitFulfillmentStock — input validation", () => {
  const cases: [string, CommitFulfillmentStockInput][] = [
    ["empty tenant", input([line("a", P1, 1, V1)], { tenantId: "" })],
    ["empty order ref", input([line("a", P1, 1, V1)], { orderRef: "" })],
    ["non-UUID fulfilment id", input([line("a", P1, 1, V1)], { fulfillmentOrderId: "nope" })],
    ["no lines", input([])],
    ["quantity 0", input([line("a", P1, 0, V1)])],
    ["fractional quantity", input([line("a", P1, 1.5, V1)])],
    ["quantity above the column maximum", input([line("a", P1, 2_147_483_648, V1)])],
    ["duplicate lineRef", input([line("a", P1, 1, V1), line("a", P1, 1, V1)])],
    ["a variant-less line without order identities", input([line("a", P1, 1)])],
  ];

  it.each(cases)("%s → ValidationError, nothing read or written", async (_name, bad) => {
    const t = buildCommitApp();
    const viaIn = await t.commit.executeIn(bad, undefined);
    const viaExecute = await t.commit.execute(bad);
    for (const result of [viaIn, viaExecute]) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toBeInstanceOf(ValidationError);
        expect(result.error).toMatchObject({
          fields: expect.arrayContaining([expect.objectContaining({ field: expect.any(String) })]),
        });
      }
    }
    expect(t.calls).toEqual([]);
    expect(t.runs.count).toBe(0);
  });
});
