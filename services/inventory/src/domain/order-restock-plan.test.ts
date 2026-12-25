import { beforeEach, describe, expect, it } from "vitest";
import {
  planOrderRestock,
  snapshotRestockPools,
  type RestockLedgerFact,
  type RestockLinePlan,
  type RestockPlanInput,
  type RestockRowFact,
} from "./order-restock-plan";
import type { RestockLineRequest } from "../application/restock-returned-items.use-case";
import { STOCK_QUANTITY_MAX } from "./stock-adjustment";
import { fid, P1, P2, V1, V2A, V2B, W1, W2 } from "../testing/stock-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

const RETURN = fid(0x601);
const OTHER_RETURN = fid(0x602);

const itemA = fid(0x201);
const itemB = fid(0x202);
const itemC = fid(0x203);

/** An `order_shipment` movement of `quantity` units from `itemId` (variant V1 of P1 at W1 unless overridden). */
function ship(
  itemId: string,
  quantity: number,
  over: Partial<RestockLedgerFact> = {},
): RestockLedgerFact {
  return {
    itemId,
    kind: "order_shipment",
    productRef: P1,
    variantRef: V1,
    warehouseId: W1,
    delta: -quantity,
    returnRequestId: null,
    ...over,
  };
}

/** An earlier `order_return` movement (of ANOTHER return unless overridden). */
function back(
  itemId: string,
  quantity: number,
  over: Partial<RestockLedgerFact> = {},
): RestockLedgerFact {
  return {
    itemId,
    kind: "order_return",
    productRef: P1,
    variantRef: V1,
    warehouseId: W1,
    delta: quantity,
    returnRequestId: OTHER_RETURN,
    ...over,
  };
}

function row(itemId: string, over: Partial<RestockRowFact> = {}): RestockRowFact {
  return {
    itemId,
    productRef: P1,
    variantRef: V1,
    warehouseId: W1,
    onHand: 10,
    reserved: 0,
    ...over,
  };
}

function line(
  n: number,
  quantity: number,
  over: Partial<RestockLineRequest> = {},
): RestockLineRequest {
  return {
    lineRef: fid(0x700 + n),
    productId: P1,
    variantId: V1,
    quantity,
    itemId: null,
    ...over,
  };
}

function plan(over: Partial<RestockPlanInput> & Pick<RestockPlanInput, "lines">) {
  return planOrderRestock({
    ledger: [ship(itemA, 5)],
    rows: [row(itemA)],
    orderLineIdentities: [{ productId: P1, variantId: V1 }],
    returnRequestId: RETURN,
    ...over,
  });
}

function only(result: ReturnType<typeof planOrderRestock>, index = 0): RestockLinePlan {
  const found = result.lines[index];
  if (found === undefined) throw new Error(`no plan for line ${index}`);
  return found;
}

describe("planOrderRestock — pool arithmetic (R1, R2, R3)", () => {
  it("R1: remaining = shipped − restocked of the pool; a request inside it is planned in full", () => {
    const result = plan({
      ledger: [ship(itemA, 5), back(itemA, 2)],
      lines: [line(1, 3)],
    });
    expect(only(result)).toEqual({
      kind: "planned",
      lineRef: fid(0x701),
      itemId: itemA,
      warehouseId: W1,
      requested: 3,
      applied: 3,
    });
    expect(result.groups).toEqual([{ itemId: itemA, quantity: 3, variantRef: V1 }]);
  });

  it("R1: a request above the remaining is capped to it (applied < requested, still planned)", () => {
    const result = plan({ ledger: [ship(itemA, 5), back(itemA, 2)], lines: [line(1, 5)] });
    expect(only(result)).toMatchObject({ kind: "planned", requested: 5, applied: 3 });
    expect(result.groups).toEqual([{ itemId: itemA, quantity: 3, variantRef: V1 }]);
  });

  it("R1: split fulfilments of one item add up (two shipment rows of the same pool)", () => {
    const result = plan({ ledger: [ship(itemA, 2), ship(itemA, 3)], lines: [line(1, 9)] });
    expect(only(result)).toMatchObject({ kind: "planned", applied: 5 });
  });

  it("R1: the pool is order × product × variant × item — another product's rows never count", () => {
    const result = plan({
      ledger: [ship(itemA, 3), ship(itemB, 7, { productRef: P2, variantRef: V2A })],
      rows: [row(itemA), row(itemB, { productRef: P2, variantRef: V2A })],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P2, variantId: V2A },
      ],
      lines: [line(1, 9)],
    });
    expect(only(result)).toMatchObject({ kind: "planned", itemId: itemA, applied: 3 });
  });

  it("R2: an earlier order_return of THIS order reduces what is left, whatever its return", () => {
    const result = plan({
      ledger: [ship(itemA, 4), back(itemA, 1), back(itemA, 1, { returnRequestId: fid(0x603) })],
      lines: [line(1, 4)],
    });
    expect(only(result)).toMatchObject({ kind: "planned", applied: 2 });
  });

  it("R2: restocked > shipped makes the balance inconsistent ⇒ review", () => {
    const result = plan({ ledger: [ship(itemA, 2), back(itemA, 3)], lines: [line(1, 1)] });
    expect(only(result)).toEqual({
      kind: "review_required",
      lineRef: fid(0x701),
      reason: "inconsistent_balances",
    });
    expect(result.groups).toEqual([]);
  });

  it("R2: an order_return with no shipment at all is inconsistent too (never a fresh pool)", () => {
    const result = plan({ ledger: [back(itemA, 1)], lines: [line(1, 1)] });
    expect(only(result)).toMatchObject({
      kind: "review_required",
      reason: "inconsistent_balances",
    });
  });

  it("R3: a variant never borrows a sibling's units — only the line's own pool counts", () => {
    const result = plan({
      ledger: [ship(itemA, 3), ship(itemB, 4, { variantRef: V2A, productRef: P1 })],
      rows: [row(itemA), row(itemB, { variantRef: V2A })],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P1, variantId: V2A },
      ],
      lines: [line(1, 6)],
    });
    expect(only(result)).toMatchObject({ kind: "planned", itemId: itemA, applied: 3 });
    expect(result.groups).toEqual([{ itemId: itemA, quantity: 3, variantRef: V1 }]);
  });

  it("R3: a sibling variant that is exhausted is not a pool for the line either", () => {
    const result = plan({
      ledger: [ship(itemA, 3), back(itemA, 3), ship(itemB, 4, { variantRef: V2A })],
      rows: [row(itemA), row(itemB, { variantRef: V2A })],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P1, variantId: V2A },
      ],
      lines: [line(1, 2)],
    });
    expect(only(result)).toEqual({
      kind: "capped_zero",
      lineRef: fid(0x701),
      requested: 2,
      itemId: itemA,
    });
  });
});

describe("planOrderRestock — zero vs absent (R7)", () => {
  it("no ledger row for the product at all ⇒ no_recorded_deduction (never 'capped')", () => {
    const result = plan({ ledger: [], rows: [row(itemA)], lines: [line(1, 2)] });
    expect(only(result)).toEqual({
      kind: "no_recorded_deduction",
      lineRef: fid(0x701),
      requested: 2,
    });
    expect(result.groups).toEqual([]);
  });

  it("a deduction of ANOTHER product only ⇒ no_recorded_deduction for this product", () => {
    const result = plan({
      ledger: [ship(itemB, 5, { productRef: P2, variantRef: V2A })],
      rows: [row(itemB, { productRef: P2, variantRef: V2A })],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P2, variantId: V2A },
      ],
      lines: [line(1, 2)],
    });
    expect(only(result)).toMatchObject({ kind: "no_recorded_deduction" });
  });

  it("a proven deduction that is fully restocked ⇒ capped_zero carrying the item", () => {
    const result = plan({ ledger: [ship(itemA, 3), back(itemA, 3)], lines: [line(1, 1)] });
    expect(only(result)).toEqual({
      kind: "capped_zero",
      lineRef: fid(0x701),
      requested: 1,
      itemId: itemA,
    });
    expect(result.groups).toEqual([]);
  });
});

describe("planOrderRestock — identity of the whole implicated item (R2.2, R4, R5)", () => {
  it("a physical row carrying the line's variant with a matching ledger variant is proven", () => {
    expect(only(plan({ lines: [line(1, 1)] }))).toMatchObject({ kind: "planned" });
  });

  it("a legacy null physical row is proven by POSITIVE ledger evidence of exactly the line's variant", () => {
    const result = plan({
      ledger: [ship(itemA, 3, { variantRef: V1 })],
      rows: [row(itemA, { variantRef: null })],
      lines: [line(1, 2)],
    });
    expect(only(result)).toMatchObject({ kind: "planned", applied: 2 });
    expect(result.groups).toEqual([{ itemId: itemA, quantity: 2, variantRef: V1 }]);
  });

  it("a legacy null row with null-only shipment history is NEVER proven by the order's sole identity (R2.2, blocker 1)", () => {
    const result = plan({
      ledger: [ship(itemA, 3, { variantRef: null })],
      rows: [row(itemA, { variantRef: null })],
      orderLineIdentities: [{ productId: P1, variantId: V1 }],
      lines: [line(1, 2)],
    });
    expect(only(result)).toEqual({
      kind: "review_required",
      lineRef: fid(0x701),
      reason: "variant_unproven",
    });
    expect(result.groups).toEqual([]);
  });

  it("a CURRENT-variant physical row with a null-variant shipment fact is refused: null shipment facts never ride a non-null row", () => {
    const result = plan({
      ledger: [ship(itemA, 2, { variantRef: null })],
      rows: [row(itemA, { variantRef: V1 })],
      orderLineIdentities: [{ productId: P1, variantId: V1 }],
      lines: [line(1, 2)],
    });
    expect(only(result)).toMatchObject({ kind: "review_required", reason: "variant_unproven" });
    expect(result.groups).toEqual([]);
  });

  it("a non-null row whose shipments are matching AND null is mixed identity, not a credited pool", () => {
    const result = plan({
      ledger: [ship(itemA, 2, { variantRef: V1 }), ship(itemA, 2, { variantRef: null })],
      rows: [row(itemA, { variantRef: V1 })],
      lines: [line(1, 4)],
    });
    expect(only(result)).toMatchObject({
      kind: "review_required",
      reason: "mixed_variant_identity",
    });
  });

  it("a prior order_return is never the proof of a legacy row's variant (return-only evidence, null shipments)", () => {
    const result = plan({
      ledger: [ship(itemA, 3, { variantRef: null }), back(itemA, 1, { variantRef: V1 })],
      rows: [row(itemA, { variantRef: null })],
      orderLineIdentities: [{ productId: P1, variantId: V1 }],
      lines: [line(1, 1)],
    });
    expect(only(result)).toMatchObject({ kind: "review_required", reason: "variant_unproven" });
    expect(result.groups).toEqual([]);
  });

  it("R4 positive: a null physical row, matching non-null shipment evidence AND a null shipment, under the single matching order identity, pools both", () => {
    const result = plan({
      ledger: [ship(itemA, 2, { variantRef: V1 }), ship(itemA, 3, { variantRef: null })],
      rows: [row(itemA, { variantRef: null })],
      orderLineIdentities: [{ productId: P1, variantId: V1 }],
      lines: [line(1, 9)],
    });
    expect(only(result)).toMatchObject({ kind: "planned", applied: 5 });
    expect(result.groups).toEqual([{ itemId: itemA, quantity: 5, variantRef: V1 }]);
  });

  it("null-only history with a null-only order identity proves nothing ⇒ variant_unproven", () => {
    const result = plan({
      ledger: [ship(itemA, 3, { variantRef: null })],
      rows: [row(itemA, { variantRef: null })],
      orderLineIdentities: [{ productId: P1, variantId: null }],
      lines: [line(1, 2, { variantId: null })],
    });
    expect(only(result)).toEqual({
      kind: "review_required",
      lineRef: fid(0x701),
      reason: "variant_unproven",
    });
  });

  it("null-only history under SEVERAL order identities for the product is unproven (the null rows could be any of them)", () => {
    const result = plan({
      ledger: [ship(itemA, 3, { variantRef: null })],
      rows: [row(itemA, { variantRef: null })],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P1, variantId: V2A },
      ],
      lines: [line(1, 2)],
    });
    expect(only(result)).toMatchObject({ kind: "review_required", reason: "variant_unproven" });
  });

  it("a null row with ledger evidence of TWO different non-null variants ⇒ mixed_variant_identity for every line of the product", () => {
    const common = {
      ledger: [ship(itemA, 3, { variantRef: V1 }), ship(itemA, 2, { variantRef: V2A })],
      rows: [row(itemA, { variantRef: null })],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P1, variantId: V2A },
      ],
    };
    const result = plan({
      ...common,
      lines: [line(1, 1), line(2, 1, { variantId: V2A })],
    });
    expect(
      result.lines.map((entry) => [entry.kind, "reason" in entry ? entry.reason : null]),
    ).toEqual([
      ["review_required", "mixed_variant_identity"],
      ["review_required", "mixed_variant_identity"],
    ]);
    expect(result.groups).toEqual([]);
  });

  it("a shared null row whose ledger names V1 and null rows under several identities is ambiguous ⇒ mixed_variant_identity", () => {
    const result = plan({
      ledger: [ship(itemA, 3, { variantRef: V1 }), ship(itemA, 2, { variantRef: null })],
      rows: [row(itemA, { variantRef: null })],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P1, variantId: V2A },
      ],
      lines: [line(1, 1)],
    });
    expect(only(result)).toMatchObject({
      kind: "review_required",
      reason: "mixed_variant_identity",
    });
  });

  it("ledger evidence of two variants on a row that currently HAS a variant ⇒ mixed_variant_identity (never sliced)", () => {
    const result = plan({
      ledger: [ship(itemA, 3, { variantRef: V1 }), ship(itemA, 2, { variantRef: V2A })],
      rows: [row(itemA)],
      lines: [line(1, 1)],
    });
    expect(only(result)).toMatchObject({
      kind: "review_required",
      reason: "mixed_variant_identity",
    });
  });

  it("the row's current variant is a different non-null variant than the ledger's ⇒ conflicting_variant", () => {
    const result = plan({
      ledger: [ship(itemA, 3, { variantRef: V1 })],
      rows: [row(itemA, { variantRef: V2B })],
      lines: [line(1, 1)],
    });
    expect(only(result)).toMatchObject({ kind: "review_required", reason: "conflicting_variant" });
  });

  it("R5: a line with no variant is unproven unless the implicated items prove exactly one variant under a sole identity", () => {
    const unproven = plan({
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P1, variantId: V2A },
      ],
      lines: [line(1, 1, { variantId: null })],
    });
    expect(only(unproven)).toMatchObject({ kind: "review_required", reason: "variant_unproven" });

    const proven = plan({
      orderLineIdentities: [{ productId: P1, variantId: V1 }],
      lines: [line(1, 1, { variantId: null })],
    });
    expect(only(proven)).toMatchObject({ kind: "planned", applied: 1 });
    expect(proven.groups).toEqual([{ itemId: itemA, quantity: 1, variantRef: V1 }]);
  });

  it("a line variant that is not the only proven variant of the order's sole identity never resolves the legacy row", () => {
    const result = plan({
      ledger: [ship(itemA, 3, { variantRef: null })],
      rows: [row(itemA, { variantRef: null })],
      orderLineIdentities: [{ productId: P1, variantId: V1 }],
      lines: [line(1, 1, { variantId: V2A })],
    });
    expect(only(result)).toMatchObject({ kind: "review_required", reason: "variant_unproven" });
  });
});

describe("planOrderRestock — row checks (R6) and conflicting identity across movements", () => {
  it("a ledger item that no longer exists ⇒ item_missing", () => {
    const result = plan({ ledger: [ship(itemA, 3)], rows: [], lines: [line(1, 1)] });
    expect(only(result)).toMatchObject({ kind: "review_required", reason: "item_missing" });
  });

  it("a missing item is a refusal even when ANOTHER item could serve the line (no silent substitution)", () => {
    const result = plan({
      ledger: [ship(itemA, 3), ship(itemB, 3)],
      rows: [row(itemB)],
      lines: [line(1, 1)],
    });
    expect(only(result)).toMatchObject({ kind: "review_required", reason: "item_missing" });
  });

  it("the row's product differs from the line's product ⇒ product_mismatch", () => {
    const result = plan({
      ledger: [ship(itemA, 3)],
      rows: [row(itemA, { productRef: P2 })],
      lines: [line(1, 1)],
    });
    expect(only(result)).toMatchObject({ kind: "review_required", reason: "product_mismatch" });
  });

  it("two ledger rows of ONE item naming different products ⇒ product_mismatch for the whole item", () => {
    const result = plan({
      ledger: [ship(itemA, 3), ship(itemA, 2, { productRef: P2, variantRef: V2A })],
      rows: [row(itemA)],
      lines: [line(1, 1)],
    });
    expect(only(result)).toMatchObject({ kind: "review_required", reason: "product_mismatch" });
  });

  it("the ledger warehouse differs from the row's current warehouse ⇒ warehouse_mismatch", () => {
    const result = plan({
      ledger: [ship(itemA, 3, { warehouseId: W2 })],
      rows: [row(itemA, { warehouseId: W1 })],
      lines: [line(1, 1)],
    });
    expect(only(result)).toMatchObject({ kind: "review_required", reason: "warehouse_mismatch" });
  });

  it("two ledger rows of ONE item naming different warehouses ⇒ warehouse_mismatch", () => {
    const result = plan({
      ledger: [ship(itemA, 3, { warehouseId: W1 }), ship(itemA, 2, { warehouseId: W2 })],
      rows: [row(itemA, { warehouseId: W1 })],
      lines: [line(1, 1)],
    });
    expect(only(result)).toMatchObject({ kind: "review_required", reason: "warehouse_mismatch" });
  });

  it("an order_return row of THIS return already in the ledger ⇒ return_already_ledgered (never a replay), for every line", () => {
    const result = plan({
      ledger: [ship(itemA, 5), back(itemA, 1, { returnRequestId: RETURN })],
      lines: [line(1, 1), line(2, 1)],
    });
    expect(
      result.lines.map((entry) => [entry.kind, "reason" in entry ? entry.reason : null]),
    ).toEqual([
      ["review_required", "return_already_ledgered"],
      ["review_required", "return_already_ledgered"],
    ]);
    expect(result.groups).toEqual([]);
  });

  it("a problem on an item of ANOTHER product does not refuse this line", () => {
    const result = plan({
      ledger: [ship(itemA, 3), ship(itemB, 3, { productRef: P2, variantRef: V2A })],
      rows: [row(itemA)],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P2, variantId: V2A },
      ],
      lines: [line(1, 1)],
    });
    expect(only(result)).toMatchObject({ kind: "planned" });
  });
});

describe("planOrderRestock — candidates and the location choice (R7)", () => {
  const twoWarehouses = {
    ledger: [ship(itemA, 3), ship(itemB, 4, { warehouseId: W2 })],
    rows: [row(itemA), row(itemB, { warehouseId: W2 })],
  };

  it("several candidates and no explicit item ⇒ location_required listing every candidate with its remaining, in item order", () => {
    const result = plan({ ...twoWarehouses, lines: [line(1, 2)] });
    expect(only(result)).toEqual({
      kind: "location_required",
      lineRef: fid(0x701),
      candidates: [
        { itemId: itemA, warehouseId: W1, remaining: 3 },
        { itemId: itemB, warehouseId: W2, remaining: 4 },
      ],
    });
    expect(result.groups).toEqual([]);
  });

  it("an explicit candidate item is honoured", () => {
    const result = plan({ ...twoWarehouses, lines: [line(1, 2, { itemId: itemB })] });
    expect(only(result)).toMatchObject({
      kind: "planned",
      itemId: itemB,
      warehouseId: W2,
      applied: 2,
    });
  });

  it("an explicit item that is NOT a candidate (foreign / stale) is never rerouted: location_required with the refreshed list", () => {
    for (const itemId of [fid(0x2ff), itemC]) {
      const result = plan({ ...twoWarehouses, lines: [line(1, 2, { itemId })] });
      expect(only(result)).toMatchObject({ kind: "location_required" });
      expect(result.groups).toEqual([]);
    }
  });

  it("a stale explicit item is refused even when only ONE other candidate remains (never silently rerouted)", () => {
    const result = plan({
      ledger: [ship(itemA, 3), back(itemA, 3), ship(itemB, 4, { warehouseId: W2 })],
      rows: [row(itemA), row(itemB, { warehouseId: W2 })],
      lines: [line(1, 2, { itemId: itemA })],
    });
    expect(only(result)).toEqual({
      kind: "location_required",
      lineRef: fid(0x701),
      candidates: [{ itemId: itemB, warehouseId: W2, remaining: 4 }],
    });
  });

  it("exactly one candidate and no explicit item ⇒ that item", () => {
    const result = plan({
      ledger: [ship(itemA, 3), back(itemA, 3), ship(itemB, 4, { warehouseId: W2 })],
      rows: [row(itemA), row(itemB, { warehouseId: W2 })],
      lines: [line(1, 2)],
    });
    expect(only(result)).toMatchObject({ kind: "planned", itemId: itemB, applied: 2 });
  });

  it("candidates are measured ONCE on the pre-allocation snapshot: an earlier line's allocation never changes a later line's candidate list", () => {
    const result = plan({
      ...twoWarehouses,
      lines: [line(1, 3, { itemId: itemA }), line(2, 1)],
    });
    expect(only(result, 0)).toMatchObject({ kind: "planned", itemId: itemA, applied: 3 });
    // item A is now empty in memory, but the second line still sees BOTH candidates
    expect(only(result, 1)).toEqual({
      kind: "location_required",
      lineRef: fid(0x702),
      candidates: [
        { itemId: itemA, warehouseId: W1, remaining: 3 },
        { itemId: itemB, warehouseId: W2, remaining: 4 },
      ],
    });
  });
});

describe("planOrderRestock — allocation (R8, R9)", () => {
  it("R8: repeated SKU lines consume one decrementing cap in persisted line order (shortfall on the later line)", () => {
    const result = plan({
      ledger: [ship(itemA, 4)],
      lines: [line(1, 3), line(2, 3), line(3, 1)],
    });
    expect(result.lines).toEqual([
      {
        kind: "planned",
        lineRef: fid(0x701),
        itemId: itemA,
        warehouseId: W1,
        requested: 3,
        applied: 3,
      },
      {
        kind: "planned",
        lineRef: fid(0x702),
        itemId: itemA,
        warehouseId: W1,
        requested: 3,
        applied: 1,
      },
      { kind: "capped_zero", lineRef: fid(0x703), requested: 1, itemId: itemA },
    ]);
    expect(result.groups).toEqual([{ itemId: itemA, quantity: 4, variantRef: V1 }]);
  });

  it("R8: never spills to another warehouse — the chosen item's cap is the only cap", () => {
    const result = plan({
      ledger: [ship(itemA, 2), ship(itemB, 9, { warehouseId: W2 })],
      rows: [row(itemA), row(itemB, { warehouseId: W2 })],
      lines: [line(1, 5, { itemId: itemA })],
    });
    expect(only(result)).toMatchObject({ kind: "planned", itemId: itemA, applied: 2 });
    expect(result.groups).toEqual([{ itemId: itemA, quantity: 2, variantRef: V1 }]);
  });

  it("R8: one group per item with the summed quantity, groups in ASCENDING item id whatever the line order", () => {
    const result = plan({
      ledger: [ship(itemB, 5, { warehouseId: W2 }), ship(itemA, 5)],
      rows: [row(itemB, { warehouseId: W2 }), row(itemA)],
      lines: [
        line(1, 2, { itemId: itemB }),
        line(2, 1, { itemId: itemA }),
        line(3, 1, { itemId: itemB }),
      ],
    });
    expect(result.groups).toEqual([
      { itemId: itemA, quantity: 1, variantRef: V1 },
      { itemId: itemB, quantity: 3, variantRef: V1 },
    ]);
  });

  it("R8: the output keeps the input line order and one entry per line, reversed inputs included", () => {
    const lines = [line(3, 1), line(2, 1), line(1, 1)];
    const result = plan({ ledger: [ship(itemA, 9)], lines });
    expect(result.lines.map((entry) => entry.lineRef)).toEqual(lines.map((entry) => entry.lineRef));
  });

  it("R9: two lines naming different variants never share one item group (the later line is not pooled onto the item)", () => {
    const result = plan({
      ledger: [ship(itemA, 5)],
      rows: [row(itemA)],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P1, variantId: V2A },
      ],
      lines: [line(1, 1), line(2, 1, { variantId: V2A })],
    });
    expect(only(result, 0)).toMatchObject({ kind: "planned", itemId: itemA });
    expect(only(result, 1)).toMatchObject({ kind: "no_recorded_deduction" });
    expect(result.groups).toEqual([{ itemId: itemA, quantity: 1, variantRef: V1 }]);
  });

  it("a group that would push onHand above STOCK_QUANTITY_MAX ⇒ quantity_overflow for its lines and no group", () => {
    const result = plan({
      ledger: [ship(itemA, 5)],
      rows: [row(itemA, { onHand: STOCK_QUANTITY_MAX - 1 })],
      lines: [line(1, 2)],
    });
    expect(only(result)).toEqual({
      kind: "review_required",
      lineRef: fid(0x701),
      reason: "quantity_overflow",
    });
    expect(result.groups).toEqual([]);
  });

  it("an exact fit to STOCK_QUANTITY_MAX is allowed", () => {
    const result = plan({
      ledger: [ship(itemA, 5)],
      rows: [row(itemA, { onHand: STOCK_QUANTITY_MAX - 2 })],
      lines: [line(1, 2)],
    });
    expect(only(result)).toMatchObject({ kind: "planned", applied: 2 });
  });

  it("does not mutate its input (pure)", () => {
    const input: RestockPlanInput = {
      ledger: Object.freeze([Object.freeze(ship(itemA, 5))]),
      rows: Object.freeze([Object.freeze(row(itemA))]),
      orderLineIdentities: Object.freeze([Object.freeze({ productId: P1, variantId: V1 })]),
      lines: Object.freeze([Object.freeze(line(1, 2))]),
      returnRequestId: RETURN,
    };
    expect(only(planOrderRestock(input))).toMatchObject({ kind: "planned", applied: 2 });
    expect(planOrderRestock(input)).toEqual(planOrderRestock(input));
  });
});

describe("planOrderRestock — fail-closed edges", () => {
  it("repeated identical order identities do not turn null-only history into proof either", () => {
    const result = plan({
      ledger: [ship(itemA, 3, { variantRef: null })],
      rows: [row(itemA, { variantRef: null })],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P1, variantId: V1 },
      ],
      lines: [line(1, 2)],
    });
    expect(only(result)).toMatchObject({ kind: "review_required", reason: "variant_unproven" });
  });

  it("repeated identical order identities DO satisfy R4 when matching shipment evidence exists", () => {
    const result = plan({
      ledger: [ship(itemA, 2, { variantRef: V1 }), ship(itemA, 1, { variantRef: null })],
      rows: [row(itemA, { variantRef: null })],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P1, variantId: V1 },
      ],
      lines: [line(1, 3)],
    });
    expect(only(result)).toMatchObject({ kind: "planned", applied: 3 });
  });

  it("an unproven item of the product blocks every line of it (unknown may feed the pool)", () => {
    const result = plan({
      ledger: [ship(itemA, 3), ship(itemB, 2, { variantRef: null })],
      rows: [row(itemA), row(itemB, { variantRef: null })],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P1, variantId: V2A },
      ],
      lines: [line(1, 1)],
    });
    expect(only(result)).toMatchObject({ kind: "review_required", reason: "variant_unproven" });
  });

  it("a sibling variant's inconsistent balance does not block this variant, but a corrupt identity does", () => {
    const common = {
      rows: [row(itemA), row(itemB, { variantRef: V2A })],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P1, variantId: V2A },
      ],
      lines: [line(1, 1)],
    };
    const siblingBalance = plan({
      ...common,
      ledger: [
        ship(itemA, 3),
        ship(itemB, 1, { variantRef: V2A }),
        back(itemB, 2, { variantRef: V2A }),
      ],
    });
    expect(only(siblingBalance)).toMatchObject({ kind: "planned", itemId: itemA });
    const siblingIdentity = plan({
      ...common,
      ledger: [ship(itemA, 3), ship(itemB, 1, { variantRef: V2A, warehouseId: W2 })],
    });
    expect(only(siblingIdentity)).toMatchObject({
      kind: "review_required",
      reason: "warehouse_mismatch",
    });
  });

  it("an explicit item over several EXHAUSTED pools is location_required with an empty refreshed list (never capped_zero, blocker 2)", () => {
    const result = plan({
      ledger: [
        ship(itemA, 2),
        back(itemA, 2),
        ship(itemB, 2, { warehouseId: W2 }),
        back(itemB, 2, { warehouseId: W2 }),
      ],
      rows: [row(itemA), row(itemB, { warehouseId: W2 })],
      lines: [line(1, 1, { itemId: fid(0x2ff) })],
    });
    expect(only(result)).toEqual({
      kind: "location_required",
      lineRef: fid(0x701),
      candidates: [],
    });
    expect(result.groups).toEqual([]);
  });

  it("an explicit item that was valid but is exhausted at the snapshot is location_required [] — not capped_zero naming it", () => {
    const result = plan({
      ledger: [ship(itemA, 2), back(itemA, 2)],
      lines: [line(1, 1, { itemId: itemA })],
    });
    expect(only(result)).toEqual({
      kind: "location_required",
      lineRef: fid(0x701),
      candidates: [],
    });
  });

  it("an explicit item when the product has NO pool at all is location_required [] — not no_recorded_deduction", () => {
    const result = plan({ ledger: [], rows: [row(itemA)], lines: [line(1, 1, { itemId: itemA })] });
    expect(only(result)).toEqual({
      kind: "location_required",
      lineRef: fid(0x701),
      candidates: [],
    });
  });

  it("an OMITTED choice keeps the absent / exhausted defaults, and a selection exhausted by an EARLIER LINE of this allocation stays capped_zero", () => {
    const exhausted = plan({ ledger: [ship(itemA, 2), back(itemA, 2)], lines: [line(1, 1)] });
    expect(only(exhausted)).toEqual({
      kind: "capped_zero",
      lineRef: fid(0x701),
      requested: 1,
      itemId: itemA,
    });
    const absent = plan({ ledger: [], rows: [], lines: [line(1, 1)] });
    expect(only(absent)).toMatchObject({ kind: "no_recorded_deduction" });
    const sameAllocation = plan({
      ledger: [ship(itemA, 2)],
      lines: [line(1, 2, { itemId: itemA }), line(2, 1, { itemId: itemA })],
    });
    expect(only(sameAllocation, 0)).toMatchObject({ kind: "planned", applied: 2 });
    expect(only(sameAllocation, 1)).toEqual({
      kind: "capped_zero",
      lineRef: fid(0x702),
      requested: 1,
      itemId: itemA,
    });
  });

  it("an order_return of this return is recognised whatever the id's case", () => {
    const result = plan({
      ledger: [ship(itemA, 5), back(itemA, 1, { returnRequestId: RETURN.toUpperCase() })],
      lines: [line(1, 1)],
    });
    expect(only(result)).toMatchObject({ reason: "return_already_ledgered" });
  });

  it("a null line variant with several order variants never resolves, even beside a refused item", () => {
    const result = plan({
      ledger: [ship(itemA, 3), ship(itemB, 1, { warehouseId: W2 })],
      rows: [row(itemA), row(itemB, { warehouseId: W1 })],
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P1, variantId: V2A },
      ],
      lines: [line(1, 1, { variantId: null })],
    });
    // the corrupt item is reported first: its identity problem is more specific than the unproven line variant
    expect(only(result)).toMatchObject({ reason: "warehouse_mismatch" });
  });
});

describe("snapshotRestockPools — the read-only pre-allocation snapshot behind the accept preview", () => {
  const snap = (over: Partial<RestockPlanInput> & Pick<RestockPlanInput, "lines">) =>
    snapshotRestockPools({
      ledger: [ship(itemA, 5)],
      rows: [row(itemA)],
      orderLineIdentities: [{ productId: P1, variantId: V1 }],
      returnRequestId: RETURN,
      ...over,
    });

  it("one pool with units left is eligible with its pre-allocation remaining; two lines on one unit both show the SAME remaining", () => {
    const result = snap({
      ledger: [ship(itemA, 3), back(itemA, 1)],
      lines: [line(1, 2), line(2, 2)],
    });
    expect(result).toEqual([
      {
        lineRef: fid(0x701),
        poolState: "eligible",
        candidates: [{ itemId: itemA, warehouseId: W1, remaining: 2 }],
      },
      {
        lineRef: fid(0x702),
        poolState: "eligible",
        candidates: [{ itemId: itemA, warehouseId: W1, remaining: 2 }],
      },
    ]);
  });

  it("several pools with units are all listed, ascending itemId, whatever the order of the ledger", () => {
    const result = snap({
      ledger: [ship(itemB, 2, { warehouseId: W2 }), ship(itemA, 4)],
      rows: [row(itemB, { warehouseId: W2 }), row(itemA)],
      lines: [line(1, 1)],
    });
    expect(result).toEqual([
      {
        lineRef: fid(0x701),
        poolState: "eligible",
        candidates: [
          { itemId: itemA, warehouseId: W1, remaining: 4 },
          { itemId: itemB, warehouseId: W2, remaining: 2 },
        ],
      },
    ]);
  });

  it("a proven deduction that was fully returned is exhausted with NO candidates; no pool at all is absent (never the same state)", () => {
    const exhausted = snap({ ledger: [ship(itemA, 2), back(itemA, 2)], lines: [line(1, 1)] });
    expect(exhausted).toEqual([{ lineRef: fid(0x701), poolState: "exhausted", candidates: [] }]);
    const absent = snap({ ledger: [], rows: [], lines: [line(1, 1)] });
    expect(absent).toEqual([{ lineRef: fid(0x701), poolState: "absent", candidates: [] }]);
  });

  it("an unprovable identity is review with the planner's own reason, never eligible and never empty-eligible", () => {
    const mixed = snap({
      ledger: [ship(itemA, 2, { variantRef: V2A }), ship(itemA, 1, { variantRef: V2B })],
      lines: [line(1, 1)],
    });
    expect(mixed).toEqual([
      {
        lineRef: fid(0x701),
        poolState: "review",
        candidates: [],
        reason: "mixed_variant_identity",
      },
    ]);
    const unproven = snap({
      orderLineIdentities: [
        { productId: P1, variantId: V1 },
        { productId: P1, variantId: V2A },
      ],
      lines: [line(1, 1, { variantId: null })],
    });
    expect(unproven[0]).toMatchObject({ poolState: "review", reason: "variant_unproven" });
  });

  it("a return already in the ledger is review (return_already_ledgered), as the planner refuses it", () => {
    const result = snap({
      ledger: [ship(itemA, 5), back(itemA, 1, { returnRequestId: RETURN })],
      lines: [line(1, 1)],
    });
    expect(result[0]).toMatchObject({ poolState: "review", reason: "return_already_ledgered" });
  });

  it("an explicit (even stale) item choice never changes the snapshot: it describes the pools, not the choice", () => {
    const plain = snap({ lines: [line(1, 1)] });
    const stale = snap({ lines: [line(1, 1, { itemId: fid(0x2ff) })] });
    expect(stale).toEqual(plain);
  });

  it("agrees with planOrderRestock: every location_required line lists exactly the snapshot candidates; planned lines are eligible", () => {
    const input: RestockPlanInput = {
      ledger: [ship(itemA, 3), ship(itemB, 4, { warehouseId: W2 })],
      rows: [row(itemA), row(itemB, { warehouseId: W2 })],
      orderLineIdentities: [{ productId: P1, variantId: V1 }],
      returnRequestId: RETURN,
      lines: [line(1, 1), line(2, 2, { itemId: itemA })],
    };
    const planned = planOrderRestock(input);
    const snapshot = snapshotRestockPools(input);
    const first = planned.lines[0];
    expect(first?.kind).toBe("location_required");
    if (first?.kind === "location_required") {
      expect(snapshot[0]?.candidates).toEqual(first.candidates);
    }
    expect(planned.lines[1]?.kind).toBe("planned");
    expect(snapshot[1]?.poolState).toBe("eligible");
  });

  it("does not mutate its input", () => {
    const input: RestockPlanInput = {
      ledger: [ship(itemA, 3)],
      rows: [row(itemA)],
      orderLineIdentities: [{ productId: P1, variantId: V1 }],
      returnRequestId: RETURN,
      lines: [line(1, 1)],
    };
    const before = JSON.stringify(input);
    snapshotRestockPools(input);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe("planOrderRestock - units a refund already put back", () => {
  const REFUND = fid(0x7ab);
  const refunded = (quantity: number, over: Partial<RestockLedgerFact> = {}) =>
    back(itemA, quantity, {
      kind: "order_refund",
      returnRequestId: null,
      refundRequestId: fid(0x702),
      ...over,
    });
  const forRefund = { returnRequestId: undefined, refundRequestId: REFUND } as const;

  it("count like returned ones, for a later return and for a later refund", () => {
    const ledger = [ship(itemA, 5), back(itemA, 1), refunded(2)];
    expect(only(plan({ ledger, lines: [line(1, 5)] }))).toMatchObject({ applied: 2 });
    expect(only(plan({ ledger, lines: [line(1, 5)], ...forRefund }))).toMatchObject({ applied: 2 });
  });

  it("more given back than shipped is inconsistent, whoever gave it back", () => {
    const ledger = [ship(itemA, 2), back(itemA, 1), refunded(2)];
    expect(only(plan({ ledger, lines: [line(1, 1)] }))).toMatchObject({
      reason: "inconsistent_balances",
    });
  });

  it("are never the proof of a legacy row's variant", () => {
    const ledger = [ship(itemA, 3, { variantRef: null }), refunded(1)];
    expect(
      only(plan({ ledger, rows: [row(itemA, { variantRef: null })], lines: [line(1, 1)] })),
    ).toMatchObject({ kind: "review_required", reason: "variant_unproven" });
  });

  it("the same refund a second time is refused, whatever the id's case; a return with that id is not", () => {
    const again = [ship(itemA, 5), refunded(1, { refundRequestId: REFUND.toUpperCase() })];
    expect(only(plan({ ledger: again, lines: [line(1, 1)], ...forRefund }))).toMatchObject({
      reason: "return_already_ledgered",
    });
    const other = [ship(itemA, 5), back(itemA, 1, { returnRequestId: REFUND })];
    expect(only(plan({ ledger: other, lines: [line(1, 1)], ...forRefund }))).toMatchObject({
      kind: "planned",
    });
  });
});
