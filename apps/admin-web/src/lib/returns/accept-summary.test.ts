import { beforeEach, describe, expect, it } from "vitest";
import { acceptSummary, canSubmitAccept, type AcceptChoice } from "./accept-summary";
import type { AcceptPreviewDto, PoolState } from "./list-dto";
import { ITEM_1, ITEM_2, LINE_A, LINE_B, WAREHOUSE_ID } from "./test-fixtures";

beforeEach(() => {
  expect.hasAssertions();
});

const lines = [
  { orderItemRef: LINE_A, quantity: 2 },
  { orderItemRef: LINE_B, quantity: 2 },
];

function candidate(itemId: string, remaining: number) {
  return { itemId, warehouseId: WAREHOUSE_ID, warehouseName: null, remaining };
}

function preview(
  a: { candidates?: ReturnType<typeof candidate>[]; state?: PoolState } = {},
  b: { candidates?: ReturnType<typeof candidate>[]; state?: PoolState } = {},
): AcceptPreviewDto {
  return {
    lines: [
      [LINE_A, a],
      [LINE_B, b],
    ].map(([ref, line]) => {
      const facts = line as typeof a;
      const state = facts.state ?? "eligible";
      return {
        orderItemRef: ref as string,
        requestedQuantity: 2,
        candidates: facts.candidates ?? [candidate(ITEM_1, 3)],
        poolState: state,
        shipmentPending: state === "pending",
        manualReturnRestock: { state: "unavailable" as const },
      };
    }),
  };
}

const restock = (itemId: string | null = null): AcceptChoice => ({
  disposition: "restock",
  itemId,
});
const discard: AcceptChoice = { disposition: "discard", itemId: null };
const both = (a: AcceptChoice, b: AcceptChoice) => ({ [LINE_A]: a, [LINE_B]: b });

describe("acceptSummary", () => {
  it("shares ONE decrementing balance per stock row, in persisted line order", () => {
    const summary = acceptSummary(lines, preview(), both(restock(), restock()));
    expect(summary).toEqual([
      {
        orderItemRef: LINE_A,
        requested: 2,
        applied: 2,
        shortfall: 0,
        state: "restock",
        itemId: ITEM_1,
        restockOffered: true,
      },
      {
        orderItemRef: LINE_B,
        requested: 2,
        applied: 1,
        shortfall: 1,
        state: "restock",
        itemId: ITEM_1,
        restockOffered: true,
      },
    ]);
    expect(canSubmitAccept(summary)).toBe(true);
  });

  it("only chosen restocks consume the balance", () => {
    const summary = acceptSummary(lines, preview(), both(discard, restock()));
    expect(summary[0]).toMatchObject({ applied: 0, shortfall: 0, state: "no_stock", itemId: null });
    expect(summary[1]).toMatchObject({ applied: 2, shortfall: 0 });
  });

  it("never spills one row's shortfall into another row", () => {
    const two = [candidate(ITEM_1, 1), candidate(ITEM_2, 5)];
    const summary = acceptSummary(
      lines,
      preview({ candidates: two }, { candidates: two }),
      both(restock(ITEM_1), restock(ITEM_1)),
    );
    expect(summary.map((line) => [line.applied, line.shortfall])).toEqual([
      [1, 1],
      [0, 2],
    ]);
    expect(summary[1]).toMatchObject({ state: "exhausted", itemId: ITEM_1 });
  });

  it("uses the smaller figure when two lines state different balances for one row", () => {
    const summary = acceptSummary(
      lines,
      preview({ candidates: [candidate(ITEM_1, 3)] }, { candidates: [candidate(ITEM_1, 1)] }),
      both(restock(), restock()),
    );
    expect(summary.map((line) => line.applied)).toEqual([1, 0]);
  });

  it("asks for a location when there are two rows and none is chosen, and consumes nothing", () => {
    const two = [candidate(ITEM_1, 3), candidate(ITEM_2, 3)];
    const summary = acceptSummary(lines, preview({ candidates: two }), both(restock(), restock()));
    expect(summary[0]).toMatchObject({
      state: "location_required",
      applied: null,
      shortfall: null,
      itemId: null,
    });
    expect(summary[1]).toMatchObject({ applied: 2 });
    expect(canSubmitAccept(summary)).toBe(false);
  });

  it.each([
    ["one other row is left", [candidate(ITEM_2, 3)]],
    ["no row is left", []],
  ])("keeps a chosen row that vanished as a stale choice when %s", (_name, candidates) => {
    const summary = acceptSummary(
      lines,
      preview({ candidates, state: candidates.length === 0 ? "exhausted" : "eligible" }),
      both(restock(ITEM_1), discard),
    );
    expect(summary[0]).toMatchObject({ state: "stale_choice", applied: null, itemId: ITEM_1 });
    expect(canSubmitAccept(summary)).toBe(false);
  });

  it.each([
    ["absent", "absent"],
    ["exhausted", "exhausted"],
  ] as const)("says nothing goes back to a %s pool, and still allows it", (state, expected) => {
    const summary = acceptSummary(
      lines,
      preview({ candidates: [], state }),
      both(restock(), discard),
    );
    expect(summary[0]).toMatchObject({
      state: expected,
      applied: 0,
      shortfall: 2,
      itemId: null,
      restockOffered: true,
    });
    expect(canSubmitAccept(summary)).toBe(true);
  });

  it.each(["pending", "review"] as const)("does not offer restock while %s", (state) => {
    const summary = acceptSummary(lines, preview({ state }), both(restock(), discard));
    expect(summary[0]).toMatchObject({ state, applied: null, restockOffered: false });
    expect(canSubmitAccept(summary)).toBe(false);
  });

  it.each([
    ["not sent", undefined],
    ["unavailable", { unavailable: true as const }],
    ["about other lines", { lines: [] }],
  ])("treats a preview that is %s as unavailable, never as zero", (_name, stated) => {
    const summary = acceptSummary(lines, stated, both(restock(), discard));
    expect(summary[0]).toMatchObject({
      state: "unavailable",
      applied: null,
      shortfall: null,
      restockOffered: false,
    });
    expect(summary[1]).toMatchObject({ state: "no_stock", applied: 0 });
    expect(canSubmitAccept(summary)).toBe(false);
    expect(canSubmitAccept(acceptSummary(lines, stated, both(discard, discard)))).toBe(true);
  });

  it("needs a choice on every line", () => {
    const summary = acceptSummary(lines, preview(), { [LINE_A]: discard });
    expect(summary[1]).toMatchObject({ state: "unchosen", applied: null, itemId: null });
    expect(canSubmitAccept(summary)).toBe(false);
    expect(canSubmitAccept([])).toBe(false);
  });
});

/* -- fix round 1, F4: the summary fails closed by itself -------------------------------------------------------- */

describe("a preview whose facts are missing or disagree", () => {
  const good = preview() as unknown as { lines: Record<string, unknown>[] };
  const broken = (first: Record<string, unknown>) => ({
    lines: [{ ...good.lines[0], ...first }, good.lines[1]],
  });

  it.each<[string, unknown]>([
    ["both alternatives at once", { unavailable: true, lines: null }],
    ["lines that are not a list", { lines: null }],
    [
      "an eligible pool, shipment pending, with no row",
      broken({ shipmentPending: true, candidates: [] }),
    ],
    ["an eligible pool with no row", broken({ candidates: [] })],
    ["a pending flag on an eligible pool", broken({ shipmentPending: true })],
    ["rows that are not a list", broken({ candidates: null })],
    ["an empty row", broken({ candidates: [candidate(ITEM_1, 0)] })],
    ["another quantity", broken({ requestedQuantity: 1 })],
    ["one line missing", { lines: [good.lines[0]] }],
    ["a foreign line", broken({ orderItemRef: ITEM_2 })],
  ])("offers no restock and states nothing for %s", (_name, stated) => {
    const summary = acceptSummary(lines, stated as AcceptPreviewDto, both(restock(), discard));
    expect(summary[0]).toMatchObject({
      state: "unavailable",
      applied: null,
      shortfall: null,
      itemId: null,
      restockOffered: false,
    });
    expect(summary[1]).toMatchObject({ state: "no_stock", applied: 0 });
    expect(canSubmitAccept(summary)).toBe(false);
    const without = acceptSummary(lines, stated as AcceptPreviewDto, both(discard, discard));
    expect(canSubmitAccept(without)).toBe(true);
  });

  it.each([0, 1.5, -1])("never estimates a line with a stored quantity of %s", (quantity) => {
    const stated = {
      lines: [{ ...good.lines[0], requestedQuantity: quantity }, good.lines[1]],
    } as unknown as AcceptPreviewDto;
    const odd = [{ ...lines[0]!, quantity }, lines[1]!];
    const summary = acceptSummary(odd, stated, both(restock(), discard));
    expect(summary[0]).toMatchObject({ state: "unavailable", applied: null });
  });
});
