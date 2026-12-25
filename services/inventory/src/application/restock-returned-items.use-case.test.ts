import { ValidationError } from "@platform/utils";
import { beforeEach, describe, expect, it } from "vitest";
import { RestockRefusalError } from "../domain/restock-errors";
import { STOCK_QUANTITY_MAX, type InventoryAdjustmentAppend } from "../domain/stock-adjustment";
import { buildCommitApp, type CommitApp } from "../testing/commit-app";
import { fid, P1, P2, STAFF, TENANT_A, TENANT_B, V1, V2A, W1, W2 } from "../testing/stock-fixtures";
import type {
  RestockReturnedItemsInput,
  RestockReturnedItemsResult,
} from "./restock-returned-items.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

const ORDER = fid(0xabc);
const RETURN = fid(0x601);
const itemOf = (n: number) => fid(0x200 + n);

let shipments = 0;

/** A recorded `order_shipment` movement (the deduction a later return takes back), written straight to the log. */
async function shipped(
  t: CommitApp,
  n: number,
  quantity: number,
  over: Partial<InventoryAdjustmentAppend> & { productRef?: string } = {},
): Promise<void> {
  shipments += 1;
  const entry: InventoryAdjustmentAppend = {
    id: fid(0x900 + shipments),
    tenantId: TENANT_A,
    itemId: itemOf(n),
    productRef: P1,
    variantRef: V1,
    warehouseId: W1,
    kind: "order_shipment",
    reason: "correction",
    delta: -quantity,
    onHandAfter: 0,
    reservedAfter: 0,
    actorId: null,
    note: null,
    orderRef: ORDER,
    fulfillmentOrderId: fid(0x800 + shipments),
    ...over,
  };
  expect(await t.app.adjustments.claimOrderShipment(entry, entry.tenantId, undefined)).toBe(true);
}

function input(
  lines: RestockReturnedItemsInput["lines"],
  extra: Partial<RestockReturnedItemsInput> = {},
): RestockReturnedItemsInput {
  return {
    tenantId: TENANT_A,
    orderRef: ORDER,
    orderRefAliases: [ORDER],
    returnRequestId: RETURN,
    actorId: STAFF.admin,
    lines,
    orderLineIdentities: [{ productId: P1, variantId: V1 }],
    ...extra,
  };
}

const line = (
  n: number,
  quantity: number,
  over: Partial<RestockReturnedItemsInput["lines"][number]> = {},
): RestockReturnedItemsInput["lines"][number] => ({
  lineRef: fid(0x700 + n),
  productId: P1,
  variantId: V1,
  quantity,
  itemId: null,
  ...over,
});

function value(
  result: { ok: true; value: RestockReturnedItemsResult } | { ok: false; error: Error },
): RestockReturnedItemsResult {
  if (!result.ok) throw new Error(`expected ok, got ${result.error.message}`);
  return result.value;
}

/** Stored state of the order's movements and rows, for before/after comparisons. */
async function state(t: CommitApp, itemNumbers: readonly number[]) {
  return {
    ledger: await t.app.adjustments.findOrderLedger(TENANT_A, [ORDER], undefined),
    rows: await Promise.all(
      itemNumbers.map(async (n) => {
        const stored = await t.row(itemOf(n));
        return stored === null
          ? null
          : {
              onHand: stored.stockLevel.onHand,
              reserved: stored.stockLevel.reserved,
              v: stored.version,
            };
      }),
    ),
    outbox: t.app.outboxStore.snapshot().length,
  };
}

describe("RestockReturnedItems.executeIn — success", () => {
  it("restocks two rows in ascending item order, claim strictly before save, one ledger row and one event per row", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await t.seedRow(2, { productId: P1, warehouseId: W2, variantId: V1 }, 4);
    await shipped(t, 1, 3);
    await shipped(t, 2, 4, { warehouseId: W2 });
    t.calls.length = 0;

    const result = value(
      await t.restock.executeIn(
        input([line(1, 2, { itemId: itemOf(2) }), line(2, 3, { itemId: itemOf(1) })]),
        undefined,
      ),
    );

    expect(result.returnRequestId).toBe(RETURN);
    expect(result.orderRef).toBe(ORDER);
    expect(result.outcomes).toEqual([
      {
        lineRef: fid(0x701),
        productId: P1,
        variantId: V1,
        requested: 2,
        applied: 2,
        shortfall: 0,
        outcome: "restocked",
        itemId: itemOf(2),
        warehouseId: W2,
      },
      {
        lineRef: fid(0x702),
        productId: P1,
        variantId: V1,
        requested: 3,
        applied: 3,
        shortfall: 0,
        outcome: "restocked",
        itemId: itemOf(1),
        warehouseId: W1,
      },
    ]);
    expect(result.rows).toEqual([
      {
        itemId: itemOf(1),
        warehouseId: W1,
        delta: 3,
        onHandAfter: 10,
        reservedAfter: 0,
        historyId: fid(0x301),
      },
      {
        itemId: itemOf(2),
        warehouseId: W2,
        delta: 2,
        onHandAfter: 6,
        reservedAfter: 0,
        historyId: fid(0x302),
      },
    ]);
    expect(t.calls).toEqual([
      "findOrderLedger",
      `findByProduct:${P1}`,
      `claimReturn:${itemOf(1)}`,
      `save:${itemOf(1)}`,
      `claimReturn:${itemOf(2)}`,
      `save:${itemOf(2)}`,
    ]);
    expect((await t.row(itemOf(1)))?.stockLevel.onHand).toBe(10);
    expect((await t.row(itemOf(2)))?.stockLevel.onHand).toBe(6);
    const returns = (await t.app.adjustments.findOrderLedger(TENANT_A, [ORDER], undefined)).filter(
      (entry) => entry.kind === "order_return",
    );
    expect(returns).toMatchObject([
      {
        id: fid(0x301),
        itemId: itemOf(1),
        productRef: P1,
        variantRef: V1,
        warehouseId: W1,
        reason: "return_restock",
        delta: 3,
        onHandAfter: 10,
        reservedAfter: 0,
        actorId: STAFF.admin,
        note: null,
        orderRef: ORDER,
        returnRequestId: RETURN,
      },
      { id: fid(0x302), itemId: itemOf(2), delta: 2, onHandAfter: 6, returnRequestId: RETURN },
    ]);
    expect(returns.every((entry) => entry.fulfillmentOrderId === undefined)).toBe(true);
    // one `inventory.inventory_item.adjusted` outbox row per saved row
    expect(t.app.outboxStore.snapshot()).toHaveLength(2);
  });

  it("reads the ledger under every alias but writes the canonical order ref", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    const alias = ORDER.toUpperCase();
    await shipped(t, 1, 3, { orderRef: alias });

    const result = value(
      await t.restock.executeIn(
        input([line(1, 2)], { orderRefAliases: [ORDER, alias] }),
        undefined,
      ),
    );

    expect(result.outcomes[0]).toMatchObject({ outcome: "restocked", applied: 2 });
    const [written] = (
      await t.app.adjustments.findOrderLedger(TENANT_A, [ORDER], undefined)
    ).filter((entry) => entry.kind === "order_return");
    expect(written?.orderRef).toBe(ORDER);
  });

  it("a legacy null row proven by positive ledger evidence is restocked and the ledger records the proven variant", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: null }, 7);
    await shipped(t, 1, 3, { variantRef: V1 });

    const result = value(await t.restock.executeIn(input([line(1, 2)]), undefined));

    expect(result.outcomes[0]).toMatchObject({ outcome: "restocked", variantId: V1 });
    const [written] = (
      await t.app.adjustments.findOrderLedger(TENANT_A, [ORDER], undefined)
    ).filter((entry) => entry.kind === "order_return");
    expect(written?.variantRef).toBe(V1);
    expect((await t.row(itemOf(1)))?.variantRef).toBeNull();
  });

  it("repeated lines of one pool share one cap, shortfall on the later line, and write ONE ledger row and ONE save", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await shipped(t, 1, 4);
    t.calls.length = 0;

    const result = value(await t.restock.executeIn(input([line(1, 3), line(2, 3)]), undefined));

    expect(result.outcomes.map((o) => [o.requested, o.applied, o.shortfall, o.outcome])).toEqual([
      [3, 3, 0, "restocked"],
      [3, 1, 2, "capped"],
    ]);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({ itemId: itemOf(1), delta: 4, onHandAfter: 11 });
    expect(t.saveCount()).toBe(1);
    expect(t.returnClaimCount()).toBe(1);
  });

  it("zero versus absent: an exhausted proven deduction is capped (0), no deduction at all is no_recorded_deduction", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await t.seedRow(2, { productId: P2, warehouseId: W1, variantId: V2A }, 7);
    await shipped(t, 1, 3);
    // an earlier return of ANOTHER request took all of it back
    await t.app.adjustments.claimOrderReturn(
      {
        id: fid(0x9f1),
        tenantId: TENANT_A,
        itemId: itemOf(1),
        productRef: P1,
        variantRef: V1,
        warehouseId: W1,
        kind: "order_return",
        reason: "return_restock",
        delta: 3,
        onHandAfter: 10,
        reservedAfter: 0,
        actorId: STAFF.admin,
        note: null,
        orderRef: ORDER,
        returnRequestId: fid(0x602),
      },
      TENANT_A,
      undefined,
    );
    const before = await state(t, [1, 2]);

    const result = value(
      await t.restock.executeIn(
        input([line(1, 2), line(2, 2, { productId: P2, variantId: V2A })], {
          orderLineIdentities: [
            { productId: P1, variantId: V1 },
            { productId: P2, variantId: V2A },
          ],
        }),
        undefined,
      ),
    );

    expect(result.outcomes).toEqual([
      {
        lineRef: fid(0x701),
        productId: P1,
        variantId: V1,
        requested: 2,
        applied: 0,
        shortfall: 2,
        outcome: "capped",
        itemId: itemOf(1),
        warehouseId: W1,
      },
      {
        lineRef: fid(0x702),
        productId: P2,
        variantId: V2A,
        requested: 2,
        applied: 0,
        shortfall: 2,
        outcome: "no_recorded_deduction",
        itemId: null,
        warehouseId: null,
      },
    ]);
    expect(result.rows).toEqual([]);
    expect(await state(t, [1, 2])).toEqual(before);
  });

  it("only the caller's tenant ledger is read: tenant B's deduction of the same order proves nothing for tenant A", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await shipped(t, 1, 3, { tenantId: TENANT_B });

    const result = value(await t.restock.executeIn(input([line(1, 2)]), undefined));

    expect(result.outcomes[0]).toMatchObject({ outcome: "no_recorded_deduction", applied: 0 });
    expect(result.rows).toEqual([]);
  });
});

describe("RestockReturnedItems.executeIn — validation (nothing is read)", () => {
  const bad: [string, Partial<RestockReturnedItemsInput>][] = [
    ["blank tenant", { tenantId: "" }],
    ["order ref that is not a UUID", { orderRef: "order-1", orderRefAliases: ["order-1"] }],
    ["aliases that omit the order ref", { orderRefAliases: [fid(0xdef)] }],
    ["return id that is not a UUID", { returnRequestId: "return-1" }],
    ["empty actor", { actorId: "" }],
    ["whitespace-only actor", { actorId: "  \t\n " }],
    ["no lines", { lines: [] }],
    ["duplicate lineRef", { lines: [line(1, 1), line(1, 1)] }],
    ["line ref that is not a UUID", { lines: [line(1, 1, { lineRef: "line-1" })] }],
    ["zero quantity", { lines: [line(1, 0)] }],
    ["fractional quantity", { lines: [line(1, 1.5)] }],
    ["NaN quantity", { lines: [line(1, Number.NaN)] }],
    ["quantity above the ceiling", { lines: [line(1, STOCK_QUANTITY_MAX + 1)] }],
    ["blank product", { lines: [line(1, 1, { productId: "" })] }],
    ["item id that is not a UUID", { lines: [line(1, 1, { itemId: "item-1" })] }],
  ];

  it.each(bad)("%s ⇒ ValidationError, no read, no write", async (_name, override) => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await shipped(t, 1, 3);
    t.calls.length = 0;
    const before = await state(t, [1]);

    const result = await t.restock.executeIn(input([line(1, 1)], override), undefined);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(ValidationError);
    expect(t.calls).toEqual([]);
    expect(await state(t, [1])).toEqual(before);
  });
});

describe("RestockReturnedItems.executeIn — refusals write nothing", () => {
  it("several candidates and no choice ⇒ RESTOCK_LOCATION_REQUIRED with the candidates; no claim, save or event", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await t.seedRow(2, { productId: P1, warehouseId: W2, variantId: V1 }, 7);
    await shipped(t, 1, 3);
    await shipped(t, 2, 4, { warehouseId: W2 });
    const before = await state(t, [1, 2]);
    t.calls.length = 0;

    const result = await t.restock.executeIn(input([line(1, 2)]), undefined);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toBeInstanceOf(RestockRefusalError);
    const refusal = result.error as RestockRefusalError;
    expect(refusal.refusalCode).toBe("RESTOCK_LOCATION_REQUIRED");
    expect(refusal.retryable).toBe(false);
    expect(refusal.lines).toEqual([
      {
        lineRef: fid(0x701),
        candidates: [
          { itemId: itemOf(1), warehouseId: W1, remaining: 3 },
          { itemId: itemOf(2), warehouseId: W2, remaining: 4 },
        ],
      },
    ]);
    expect(t.calls.some((call) => call.startsWith("claimReturn") || call.startsWith("save"))).toBe(
      false,
    );
    expect(await state(t, [1, 2])).toEqual(before);
  });

  it("a stale explicit choice is never rerouted: RESTOCK_LOCATION_REQUIRED with the refreshed candidates", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await t.seedRow(2, { productId: P1, warehouseId: W2, variantId: V1 }, 7);
    await shipped(t, 1, 3);
    await shipped(t, 2, 4, { warehouseId: W2 });

    const result = await t.restock.executeIn(
      input([line(1, 2, { itemId: fid(0x2ff) })]),
      undefined,
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect((result.error as RestockRefusalError).refusalCode).toBe("RESTOCK_LOCATION_REQUIRED");
    }
    expect(t.saveCount()).toBe(0);
  });

  it("an ambiguous shared row ⇒ RESTOCK_REVIEW_REQUIRED with the reason; nothing is rerouted", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: null }, 7);
    await shipped(t, 1, 2, { variantRef: V1 });
    await shipped(t, 1, 2, { variantRef: V2A });
    const before = await state(t, [1]);

    const result = await t.restock.executeIn(
      input([line(1, 1)], {
        orderLineIdentities: [
          { productId: P1, variantId: V1 },
          { productId: P1, variantId: V2A },
        ],
      }),
      undefined,
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    const refusal = result.error as RestockRefusalError;
    expect(refusal.refusalCode).toBe("RESTOCK_REVIEW_REQUIRED");
    expect(refusal.lines).toEqual([{ lineRef: fid(0x701), reason: "mixed_variant_identity" }]);
    expect(refusal.code).toBe("RESTOCK_REVIEW_REQUIRED");
    expect(await state(t, [1])).toEqual(before);
  });

  it("a review line wins over a location line: one refusal listing both, still nothing written", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await t.seedRow(2, { productId: P1, warehouseId: W2, variantId: V1 }, 7);
    await shipped(t, 1, 3);
    await shipped(t, 2, 4, { warehouseId: W2 });

    const result = await t.restock.executeIn(
      input([line(1, 1), line(2, 1, { variantId: null })], {
        orderLineIdentities: [
          { productId: P1, variantId: V1 },
          { productId: P1, variantId: V2A },
        ],
      }),
      undefined,
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    const refusal = result.error as RestockRefusalError;
    expect(refusal.refusalCode).toBe("RESTOCK_REVIEW_REQUIRED");
    expect(refusal.lines.map((entry) => [entry.lineRef, entry.reason ?? null])).toEqual([
      [fid(0x701), null],
      [fid(0x702), "variant_unproven"],
    ]);
    expect(refusal.lines[0]?.candidates).toHaveLength(2);
    expect(t.saveCount()).toBe(0);
    expect(t.returnClaimCount()).toBe(0);
  });

  it("units that would push on-hand above the supported maximum ⇒ RESTOCK_REVIEW_REQUIRED quantity_overflow", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, STOCK_QUANTITY_MAX - 1);
    await shipped(t, 1, 5);

    const result = await t.restock.executeIn(input([line(1, 2)]), undefined);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect((result.error as RestockRefusalError).lines).toEqual([
      { lineRef: fid(0x701), reason: "quantity_overflow" },
    ]);
    expect(t.saveCount()).toBe(0);
  });
});

describe("RestockReturnedItems.executeIn — replay is never success (B7) and late failures throw", () => {
  it("the same return a second time is refused as return_already_ledgered; stock and ledger are untouched", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await shipped(t, 1, 3);
    value(await t.restock.executeIn(input([line(1, 2)]), undefined));
    const before = await state(t, [1]);
    const claims = t.returnClaimCount();

    const replay = await t.restock.executeIn(input([line(1, 2)]), undefined);

    expect(replay.ok).toBe(false);
    if (replay.ok) return;
    expect((replay.error as RestockRefusalError).lines).toEqual([
      { lineRef: fid(0x701), reason: "return_already_ledgered" },
    ]);
    expect(t.returnClaimCount()).toBe(claims);
    expect(await state(t, [1])).toEqual(before);
  });

  it("a lost claim THROWS (never already_restocked) and the transaction rolls back every earlier write", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await t.seedRow(2, { productId: P1, warehouseId: W2, variantId: V1 }, 7);
    await shipped(t, 1, 3);
    await shipped(t, 2, 4, { warehouseId: W2 });
    const before = await state(t, [1, 2]);
    t.hooks.claimReturn = (nth) => (nth === 2 ? false : undefined);

    await expect(
      t.app.tenantUnitOfWork.run(TENANT_A, (tx) =>
        t.restock.executeIn(
          input([line(1, 1, { itemId: itemOf(1) }), line(2, 1, { itemId: itemOf(2) })]),
          tx,
        ),
      ),
    ).rejects.toThrow(/claim lost/);

    expect(t.returnClaimCount()).toBe(2);
    expect(await state(t, [1, 2])).toEqual(before);
  });

  it("a save that throws after the first item rolls back the claims, balances and events", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await t.seedRow(2, { productId: P1, warehouseId: W2, variantId: V1 }, 7);
    await shipped(t, 1, 3);
    await shipped(t, 2, 4, { warehouseId: W2 });
    const before = await state(t, [1, 2]);
    t.hooks.beforeSave = (_itemId, nth) => {
      if (nth === 2) throw new Error("boom on the second save");
    };

    await expect(
      t.app.tenantUnitOfWork.run(TENANT_A, (tx) =>
        t.restock.executeIn(
          input([line(1, 1, { itemId: itemOf(1) }), line(2, 1, { itemId: itemOf(2) })]),
          tx,
        ),
      ),
    ).rejects.toThrow("boom on the second save");

    expect(t.saveCount()).toBe(2);
    expect(await state(t, [1, 2])).toEqual(before);
    expect((await t.row(itemOf(1)))?.stockLevel.onHand).toBe(7);
  });
});

describe("RestockReturnedItems.previewIn", () => {
  it("returns the same outcomes as executeIn without a claim, save, event or history id", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await shipped(t, 1, 3);
    const before = await state(t, [1]);
    t.calls.length = 0;

    const preview = value(await t.restock.previewIn(input([line(1, 5)]), undefined));

    expect(preview.outcomes).toEqual([
      {
        lineRef: fid(0x701),
        productId: P1,
        variantId: V1,
        requested: 5,
        applied: 3,
        shortfall: 2,
        outcome: "capped",
        itemId: itemOf(1),
        warehouseId: W1,
      },
    ]);
    expect(preview.rows).toEqual([]);
    expect(t.calls).toEqual(["findOrderLedger", `findByProduct:${P1}`]);
    expect(await state(t, [1])).toEqual(before);

    const executed = value(await t.restock.executeIn(input([line(1, 5)]), undefined));
    expect(executed.outcomes).toEqual(preview.outcomes);
    // the preview did not consume a history id: the real write still gets the first one
    expect(executed.rows[0]?.historyId).toBe(fid(0x301));
  });

  it("refuses exactly like executeIn (candidates for the staff picker) and validates its input", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await t.seedRow(2, { productId: P1, warehouseId: W2, variantId: V1 }, 7);
    await shipped(t, 1, 3);
    await shipped(t, 2, 4, { warehouseId: W2 });

    const refused = await t.restock.previewIn(input([line(1, 1)]), undefined);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect((refused.error as RestockRefusalError).refusalCode).toBe("RESTOCK_LOCATION_REQUIRED");
    }

    const invalid = await t.restock.previewIn(input([line(1, 0)]), undefined);
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.error).toBeInstanceOf(ValidationError);
  });
});

describe("RestockReturnedItems — shortfall on every outcome (L-A6, blocker 3)", () => {
  it("repeated SKU lines: executeIn and previewIn both return requested − applied for full, partial and exhausted lines", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await shipped(t, 1, 4);
    const lines = [line(1, 3), line(2, 3), line(3, 2)];

    const preview = value(await t.restock.previewIn(input(lines), undefined));
    const executed = value(await t.restock.executeIn(input(lines), undefined));

    const shape = (result: RestockReturnedItemsResult) =>
      result.outcomes.map((o) => [o.requested, o.applied, o.shortfall, o.outcome]);
    const expected = [
      [3, 3, 0, "restocked"],
      [3, 1, 2, "capped"],
      [2, 0, 2, "capped"],
    ];
    expect(shape(preview)).toEqual(expected);
    expect(shape(executed)).toEqual(expected);
    for (const outcome of [...preview.outcomes, ...executed.outcomes]) {
      expect(outcome.shortfall).toBe(outcome.requested - outcome.applied);
    }
  });

  it("an absent deduction reports the whole request as shortfall in both methods", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    for (const method of ["previewIn", "executeIn"] as const) {
      const result = value(await t.restock[method](input([line(1, 4)]), undefined));
      expect(result.outcomes[0]).toMatchObject({
        applied: 0,
        shortfall: 4,
        outcome: "no_recorded_deduction",
      });
    }
  });
});

describe("RestockReturnedItems — unproven deductions are refused through execute and preview (R2.2, blocker 1)", () => {
  const unproven: [string, () => Promise<CommitApp>][] = [
    [
      "null physical row + null-only shipment history + a sole matching order identity",
      async () => {
        const t = buildCommitApp();
        await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: null }, 7);
        await shipped(t, 1, 2, { variantRef: null });
        return t;
      },
    ],
    [
      "current-V physical row + a null-variant shipment",
      async () => {
        const t = buildCommitApp();
        await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
        await shipped(t, 1, 2, { variantRef: null });
        return t;
      },
    ],
    [
      "null physical row whose only non-null evidence is a prior order_return",
      async () => {
        const t = buildCommitApp();
        await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: null }, 7);
        await shipped(t, 1, 3, { variantRef: null });
        await t.app.adjustments.claimOrderReturn(
          {
            id: fid(0x9f2),
            tenantId: TENANT_A,
            itemId: itemOf(1),
            productRef: P1,
            variantRef: V1,
            warehouseId: W1,
            kind: "order_return",
            reason: "return_restock",
            delta: 1,
            onHandAfter: 8,
            reservedAfter: 0,
            actorId: STAFF.admin,
            note: null,
            orderRef: ORDER,
            returnRequestId: fid(0x602),
          },
          TENANT_A,
          undefined,
        );
        return t;
      },
    ],
  ];

  it.each(unproven)(
    "%s ⇒ RESTOCK_REVIEW_REQUIRED, no claim, no save, no event",
    async (_name, build) => {
      for (const method of ["previewIn", "executeIn"] as const) {
        const t = await build();
        const before = await state(t, [1]);
        t.calls.length = 0;

        const result = await t.restock[method](input([line(1, 1)]), undefined);

        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect((result.error as RestockRefusalError).refusalCode).toBe("RESTOCK_REVIEW_REQUIRED");
          expect((result.error as RestockRefusalError).lines[0]?.reason).toMatch(
            /^(variant_unproven|mixed_variant_identity)$/,
          );
        }
        expect(
          t.calls.some((call) => call.startsWith("claimReturn") || call.startsWith("save")),
        ).toBe(false);
        expect(await state(t, [1])).toEqual(before);
      }
    },
  );
});

describe("RestockReturnedItems — a stale or foreign explicit choice is location_required, never defaulted (R7, blocker 2)", () => {
  const stale: [string, () => Promise<{ t: CommitApp; choice: string; rows: number[] }>][] = [
    [
      "no deduction at all for the product (absent pool)",
      async () => {
        const t = buildCommitApp();
        await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
        return { t, choice: itemOf(1), rows: [1] };
      },
    ],
    [
      "the selected row's deduction is already fully restocked (selected-now-exhausted)",
      async () => {
        const t = buildCommitApp();
        await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
        await shipped(t, 1, 2);
        await t.app.adjustments.claimOrderReturn(
          {
            id: fid(0x9f3),
            tenantId: TENANT_A,
            itemId: itemOf(1),
            productRef: P1,
            variantRef: V1,
            warehouseId: W1,
            kind: "order_return",
            reason: "return_restock",
            delta: 2,
            onHandAfter: 9,
            reservedAfter: 0,
            actorId: STAFF.admin,
            note: null,
            orderRef: ORDER,
            returnRequestId: fid(0x602),
          },
          TENANT_A,
          undefined,
        );
        return { t, choice: itemOf(1), rows: [1] };
      },
    ],
    [
      "a foreign item id over an exhausted pool",
      async () => {
        const t = buildCommitApp();
        await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
        await shipped(t, 1, 2);
        await t.app.adjustments.claimOrderReturn(
          {
            id: fid(0x9f4),
            tenantId: TENANT_A,
            itemId: itemOf(1),
            productRef: P1,
            variantRef: V1,
            warehouseId: W1,
            kind: "order_return",
            reason: "return_restock",
            delta: 2,
            onHandAfter: 9,
            reservedAfter: 0,
            actorId: STAFF.admin,
            note: null,
            orderRef: ORDER,
            returnRequestId: fid(0x602),
          },
          TENANT_A,
          undefined,
        );
        return { t, choice: fid(0x2ff), rows: [1] };
      },
    ],
  ];

  it.each(stale)(
    "%s ⇒ RESTOCK_LOCATION_REQUIRED with an empty refreshed list, nothing written",
    async (_name, build) => {
      for (const method of ["previewIn", "executeIn"] as const) {
        const { t, choice, rows } = await build();
        const before = await state(t, rows);
        t.calls.length = 0;

        const result = await t.restock[method](input([line(1, 1, { itemId: choice })]), undefined);

        expect(result.ok).toBe(false);
        if (!result.ok) {
          const refusal = result.error as RestockRefusalError;
          expect(refusal.refusalCode).toBe("RESTOCK_LOCATION_REQUIRED");
          expect(refusal.lines).toEqual([{ lineRef: fid(0x701), candidates: [] }]);
        }
        expect(
          t.calls.some((call) => call.startsWith("claimReturn") || call.startsWith("save")),
        ).toBe(false);
        expect(await state(t, rows)).toEqual(before);
      }
    },
  );

  it("a choice valid at the snapshot but exhausted by an EARLIER line of the same allocation stays capped (applied 0, shortfall = requested)", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await shipped(t, 1, 2);

    const result = value(
      await t.restock.executeIn(
        input([line(1, 2, { itemId: itemOf(1) }), line(2, 1, { itemId: itemOf(1) })]),
        undefined,
      ),
    );

    expect(result.outcomes.map((o) => [o.applied, o.shortfall, o.outcome])).toEqual([
      [2, 0, "restocked"],
      [0, 1, "capped"],
    ]);
  });
});

describe("RestockReturnedItems.snapshotIn — the read-only candidate snapshot", () => {
  it("returns every eligible pool per line plus the earliest shipment anchor, and writes nothing", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await t.seedRow(2, { productId: P1, warehouseId: W2, variantId: V1 }, 4);
    await shipped(t, 1, 3);
    await shipped(t, 2, 4, { warehouseId: W2 });
    const before = await state(t, [1, 2]);
    t.calls.length = 0;

    const result = await t.restock.snapshotIn(input([line(1, 2), line(2, 1)]), undefined);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.lines).toEqual([
      {
        lineRef: fid(0x701),
        poolState: "eligible",
        candidates: [
          { itemId: itemOf(1), warehouseId: W1, remaining: 3 },
          { itemId: itemOf(2), warehouseId: W2, remaining: 4 },
        ],
      },
      {
        lineRef: fid(0x702),
        poolState: "eligible",
        candidates: [
          { itemId: itemOf(1), warehouseId: W1, remaining: 3 },
          { itemId: itemOf(2), warehouseId: W2, remaining: 4 },
        ],
      },
    ]);
    const shipments = before.ledger.filter((entry) => entry.kind === "order_shipment");
    expect(result.value.firstShipmentAt).toEqual(
      new Date(Math.min(...shipments.map((entry) => entry.createdAt.getTime()))),
    );
    expect(t.calls.some((call) => call.startsWith("claimReturn") || call.startsWith("save"))).toBe(
      false,
    );
    expect(await state(t, [1, 2])).toEqual(before);
  });

  it("an order with no shipment has no anchor (null, never a made-up date); an order_return alone is not one", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);

    const none = await t.restock.snapshotIn(input([line(1, 1)]), undefined);

    expect(none.ok && none.value.firstShipmentAt).toBeNull();
    expect(none.ok && none.value.lines[0]?.poolState).toBe("absent");
    // a ledger that holds ONLY an order_return row (no shipment): still no anchor
    expect(
      await t.app.adjustments.claimOrderReturn(
        {
          id: fid(0x910),
          tenantId: TENANT_A,
          itemId: itemOf(1),
          productRef: P1,
          variantRef: V1,
          warehouseId: W1,
          kind: "order_return",
          reason: "return_restock",
          delta: 1,
          onHandAfter: 8,
          reservedAfter: 0,
          actorId: STAFF.admin,
          note: null,
          orderRef: ORDER,
          returnRequestId: fid(0x602),
        },
        TENANT_A,
        undefined,
      ),
    ).toBe(true);
    const onlyReturn = await t.restock.snapshotIn(input([line(1, 1)]), undefined);
    expect(onlyReturn.ok && onlyReturn.value.firstShipmentAt).toBeNull();
    await shipped(t, 1, 2);
    const withShipment = await t.restock.snapshotIn(input([line(1, 1)]), undefined);
    expect(withShipment.ok && withShipment.value.firstShipmentAt).toBeInstanceOf(Date);
  });

  it("reads the ledger under every alias spelling it is given, and only that order's rows", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    const upper = ORDER.toUpperCase();
    await shipped(t, 1, 3, { orderRef: upper });
    t.calls.length = 0;

    const canonicalOnly = await t.restock.snapshotIn(input([line(1, 1)]), undefined);
    const withAlias = await t.restock.snapshotIn(
      input([line(1, 1)], { orderRefAliases: [ORDER, upper] }),
      undefined,
    );

    expect(canonicalOnly.ok && canonicalOnly.value.lines[0]?.poolState).toBe("absent");
    expect(withAlias.ok && withAlias.value.lines[0]).toMatchObject({
      poolState: "eligible",
      candidates: [{ itemId: itemOf(1), remaining: 3 }],
    });
  });

  it("an invalid input is a pre-read ValidationError and reads nothing", async () => {
    const t = buildCommitApp();
    t.calls.length = 0;

    const result = await t.restock.snapshotIn(input([line(1, 0)]), undefined);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(ValidationError);
    expect(t.calls).toEqual([]);
  });

  it("reads the ledger first, then each product's rows once ascending, like executeIn (one stable snapshot)", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await t.seedRow(2, { productId: P2, warehouseId: W1, variantId: V2A }, 7);
    await shipped(t, 1, 3);
    t.calls.length = 0;

    await t.restock.snapshotIn(
      input([line(1, 1, { productId: P2, variantId: V2A }), line(2, 1)], {
        orderLineIdentities: [
          { productId: P1, variantId: V1 },
          { productId: P2, variantId: V2A },
        ],
      }),
      undefined,
    );

    expect(t.calls).toEqual(["findOrderLedger", `findByProduct:${P1}`, `findByProduct:${P2}`]);
  });
});

describe("RestockReturnedItems - for a refund", () => {
  const REFUND = fid(0x7ab);
  const refundInput = (lines: RestockReturnedItemsInput["lines"]): RestockReturnedItemsInput => {
    const { returnRequestId: _return, ...rest } = input(lines);
    return { ...rest, refundRequestId: REFUND };
  };

  it("writes an order_refund row under the refund's id, and a later return gets only what is left", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await shipped(t, 1, 3);

    const refunded = value(await t.restock.executeIn(refundInput([line(1, 2)]), undefined));

    expect(refunded.outcomes[0]).toMatchObject({ outcome: "restocked", applied: 2 });
    const { ledger, rows } = await state(t, [1]);
    expect(rows[0]?.onHand).toBe(9);
    const written = ledger.find((entry) => entry.kind !== "order_shipment");
    expect(written).toMatchObject({
      kind: "order_refund",
      reason: "return_restock",
      delta: 2,
      actorId: STAFF.admin,
      orderRef: ORDER,
      refundRequestId: REFUND,
    });
    expect(written?.returnRequestId ?? null).toBeNull();
    const returned = value(await t.restock.executeIn(input([line(1, 2)]), undefined));
    expect(returned.outcomes[0]).toMatchObject({ outcome: "capped", applied: 1 });
    expect((await t.row(itemOf(1)))?.stockLevel.onHand).toBe(10);
  });

  it("a refund after a return gets only what is left", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await shipped(t, 1, 3);
    value(await t.restock.executeIn(input([line(1, 2)]), undefined));
    const refunded = value(await t.restock.executeIn(refundInput([line(1, 3)]), undefined));
    expect(refunded.outcomes[0]).toMatchObject({ applied: 1, shortfall: 2 });
  });

  it("a second time is refused, and a lost claim throws", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await shipped(t, 1, 3);
    t.hooks.claimRefund = (nth) => (nth === 1 ? false : undefined);
    await expect(t.restock.executeIn(refundInput([line(1, 1)]), undefined)).rejects.toThrow(
      /claim lost/,
    );
    value(await t.restock.executeIn(refundInput([line(1, 1)]), undefined));
    const again = await t.restock.executeIn(refundInput([line(1, 1)]), undefined);
    expect(again.ok).toBe(false);
  });

  it("needs exactly one source, a return or a refund", async () => {
    const t = buildCommitApp();
    const { returnRequestId: _return, ...none } = input([line(1, 1)]);
    for (const bad of [none, { ...input([line(1, 1)]), refundRequestId: REFUND }]) {
      const result = await t.restock.executeIn(bad, undefined);
      expect(result.ok === false && result.error).toBeInstanceOf(ValidationError);
    }
    expect(t.calls).toEqual([]);
  });

  it("the read-only snapshot needs neither a source nor a staff member", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 7);
    await shipped(t, 1, 3);
    const { returnRequestId: _return, actorId: _actor, ...facts } = input([line(1, 1)]);
    const snapshot = await t.restock.snapshotIn(facts, undefined);
    expect(snapshot.ok && snapshot.value.lines[0]).toMatchObject({
      poolState: "eligible",
      candidates: [{ itemId: itemOf(1), warehouseId: W1, remaining: 3 }],
    });
  });
});
