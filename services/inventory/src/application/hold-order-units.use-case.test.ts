import { ValidationError } from "@platform/utils";
import { beforeEach, describe, expect, it } from "vitest";
import { buildCommitApp } from "../testing/commit-app";
import { fid, P1, P2, TENANT_A, V1, V2A, V2B, W1, W2 } from "../testing/stock-fixtures";
import { HoldOrderUnits, type HoldUnits, StockShortageError } from "./hold-order-units.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

const ORDER = fid(0x700);
const OTHER_ORDER = fid(0x701);
/** A location the shop switched off: it is never among the ids given. */
const CLOSED = "closed-location";

type App = ReturnType<typeof buildCommitApp>;

const hold = (t: App, units: readonly HoldUnits[], locationIds: readonly string[] = [W1, W2]) =>
  new HoldOrderUnits({
    items: t.items,
    idGenerator: t.app.deps.idGenerator,
    clock: t.app.deps.clock,
  }).executeIn({ tenantId: TENANT_A, orderRef: ORDER, locationIds, units }, undefined);

const units = (
  productId: string,
  variantId: string,
  quantity: number,
  policy: "deny" | "continue" = "deny",
): HoldUnits => ({ productId, variantId, quantity, policy });

const seed = (
  t: App,
  n: number,
  variantId: string | null,
  warehouseId: string,
  onHand: number,
  held: Readonly<Record<string, number>> = {},
  productId = P1,
) =>
  t.seedRow(
    n,
    { productId, warehouseId, variantId },
    onHand,
    Object.entries(held).map(([reference, quantity]) => ({ reference, quantity })),
  );

/** [units held for the order, the row's reserved total, how many reservations the order has on it] */
const on = async (t: App, rowId: string) => {
  const row = await t.row(rowId);
  const mine = (row?.reservations ?? []).filter((r) => r.reference === ORDER);
  return [
    mine.reduce((sum, r) => sum + r.quantity.value, 0),
    row?.stockLevel.reserved,
    mine.length,
  ];
};

async function shortages(result: ReturnType<typeof hold>) {
  const answer = await result;
  if (answer.ok) throw new Error("expected a shortage");
  expect(answer.error).toBeInstanceOf(StockShortageError);
  return (answer.error as StockShortageError).shortages;
}

describe("HoldOrderUnits", () => {
  it("raises the hold the order has: the same reservation, one row, one stock event", async () => {
    const t = buildCommitApp();
    const row = await seed(t, 1, V1, W1, 10, { [ORDER]: 2, [OTHER_ORDER]: 1 });
    const before = (await t.row(row))?.reservations.find((r) => r.reference === ORDER);
    const events = t.app.outboxStore.snapshot().length;
    const result = await hold(t, [units(P1, V1, 3)]);
    expect(result).toEqual({ ok: true, value: { held: 3 } });
    expect(await on(t, row)).toEqual([5, 6, 1]);
    const after = (await t.row(row))?.reservations.find((r) => r.reference === ORDER);
    expect(after?.id.toString()).toBe(before?.id.toString());
    const written = t.app.outboxStore.snapshot().slice(events);
    expect(written).toHaveLength(1);
    expect(new TextDecoder().decode(written[0]?.payload)).toContain('"reason":"reserved"');
  });

  it("stays on the held row, though it is switched off and another has more", async () => {
    const t = buildCommitApp();
    const held = await seed(t, 1, V1, CLOSED, 5, { [ORDER]: 1 });
    const fuller = await seed(t, 2, V1, W1, 50);
    await hold(t, [units(P1, V1, 2)]);
    expect(await on(t, held)).toEqual([3, 3, 1]);
    expect(await on(t, fuller)).toEqual([0, 0, 0]);
  });

  it("refuses a held row that is short, without a hold elsewhere", async () => {
    const t = buildCommitApp();
    const held = await seed(t, 1, V1, W1, 3, { [ORDER]: 2 });
    const fuller = await seed(t, 2, V1, W2, 50);
    expect(await shortages(hold(t, [units(P1, V1, 2)]))).toEqual([
      { productId: P1, variantId: V1, requested: 2, available: 1 },
    ]);
    expect(await on(t, held)).toEqual([2, 2, 1]);
    expect(await on(t, fuller)).toEqual([0, 0, 0]);
  });

  it("a variant not yet held goes to the active location with most of it", async () => {
    const t = buildCommitApp();
    const few = await seed(t, 1, V1, W1, 3);
    const most = await seed(t, 2, V1, W2, 8);
    const closed = await seed(t, 3, V1, CLOSED, 99);
    await hold(t, [units(P1, V1, 2)]);
    expect(await on(t, most)).toEqual([2, 2, 1]);
    expect([await on(t, few), await on(t, closed)]).toEqual([
      [0, 0, 0],
      [0, 0, 0],
    ]);
  });

  it("a tie goes to the location named first", async () => {
    const t = buildCommitApp();
    const first = await seed(t, 1, V1, W1, 4);
    const second = await seed(t, 2, V1, W2, 4);
    await hold(t, [units(P1, V1, 1)], [W2, W1]);
    expect(await on(t, second)).toEqual([1, 1, 1]);
    expect(await on(t, first)).toEqual([0, 0, 0]);
  });

  it("names every short line and saves nothing, not even the line that fits", async () => {
    const t = buildCommitApp();
    const fits = await seed(t, 1, V1, W1, 10);
    await seed(t, 2, V2A, W1, 1, {}, P2);
    await seed(t, 3, V2B, W1, 2, {}, P2);
    expect(
      await shortages(hold(t, [units(P1, V1, 1), units(P2, V2A, 4), units(P2, V2B, 3)])),
    ).toEqual([
      { productId: P2, variantId: V2A, requested: 4, available: 1 },
      { productId: P2, variantId: V2B, requested: 3, available: 2 },
    ]);
    expect(t.saveCount()).toBe(0);
    expect(await on(t, fits)).toEqual([0, 0, 0]);
  });

  it.each([
    [[W1], 0],
    [[], 0],
  ])("no row or no location (%j) is a shortage with nothing available", async (ids, available) => {
    const t = buildCommitApp();
    expect(await shortages(hold(t, [units(P1, V1, 1)], ids))).toEqual([
      { productId: P1, variantId: V1, requested: 1, available },
    ]);
  });

  it.each([
    ["what there is", 3, 3],
    ["all of it when there is enough", 9, 5],
    ["nothing when there is none", 0, 0],
  ])("keep selling holds %s", async (_name, onHand, held) => {
    const t = buildCommitApp();
    const row = await seed(t, 1, V1, W1, onHand);
    const result = await hold(t, [units(P1, V1, 5, "continue")]);
    expect(result).toEqual({ ok: true, value: { held } });
    expect(await on(t, row)).toEqual([held, held, held === 0 ? 0 : 1]);
    expect(t.saveCount()).toBe(held === 0 ? 0 : 1);
  });

  it("uses the product's only row without a variant, as the stock lookup does", async () => {
    const t = buildCommitApp();
    const legacy = await seed(t, 1, null, W1, 5);
    await hold(t, [units(P1, V1, 2)]);
    expect(await on(t, legacy)).toEqual([2, 2, 1]);
  });

  it("does not use a row without a variant where the product has other rows", async () => {
    const t = buildCommitApp();
    const legacy = await seed(t, 1, null, W1, 50, {}, P2);
    await seed(t, 2, V2B, W1, 1, {}, P2);
    expect(await shortages(hold(t, [units(P2, V2A, 1)], [W1]))).toEqual([
      { productId: P2, variantId: V2A, requested: 1, available: 0 },
    ]);
    expect(await on(t, legacy)).toEqual([0, 0, 0]);
  });

  it("two variants on one row without a variant share its stock and its one hold", async () => {
    const t = buildCommitApp();
    const legacy = await seed(t, 1, null, W1, 5, {}, P2);
    expect(await shortages(hold(t, [units(P2, V2A, 3), units(P2, V2B, 3)]))).toEqual([
      { productId: P2, variantId: V2B, requested: 3, available: 2 },
    ]);
    await hold(t, [units(P2, V2A, 3), units(P2, V2B, 2)]);
    expect(await on(t, legacy)).toEqual([5, 5, 1]);
    expect(t.saveCount()).toBe(1);
  });

  it("saves the rows in ascending id, each once", async () => {
    const t = buildCommitApp();
    const second = await seed(t, 2, V1, W1, 5);
    const first = await seed(t, 1, V2A, W1, 5, {}, P2);
    await hold(t, [units(P1, V1, 1), units(P2, V2A, 1)]);
    expect(t.calls.filter((call) => call.startsWith("save:"))).toEqual([
      `save:${first}`,
      `save:${second}`,
    ]);
  });

  it.each([
    ["a variant named twice", [units(P1, V1, 1), units(P1, V1, 2)]],
    ["a quantity of nothing", [units(P1, V1, 0)]],
    ["a fraction", [units(P1, V1, 1.5)]],
    ["no variant", [units(P1, "", 1)]],
  ])("refuses %s", async (_name, asked) => {
    const t = buildCommitApp();
    await seed(t, 1, V1, W1, 5);
    const result = await hold(t, asked);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(ValidationError);
    expect(t.saveCount()).toBe(0);
  });
});

describe("HoldOrderUnits.shortagesIn: what a hold would refuse, without holding anything", () => {
  const ask = async (t: App, asked: readonly HoldUnits[]) => {
    const result = await new HoldOrderUnits({
      items: t.items,
      idGenerator: t.app.deps.idGenerator,
      clock: t.app.deps.clock,
    }).shortagesIn(
      { tenantId: TENANT_A, orderRef: ORDER, locationIds: [W1, W2], units: asked },
      undefined,
    );
    if (!result.ok) throw result.error;
    return result.value;
  };

  it("names the lines a hold would name, and writes nothing", async () => {
    const t = buildCommitApp();
    const held = await seed(t, 1, V1, W1, 3, { [ORDER]: 2 });
    const free = await seed(t, 2, V2A, W1, 9, {}, P2);
    const versions = [(await t.row(held))?.version, (await t.row(free))?.version];
    expect(await ask(t, [units(P1, V1, 2), units(P2, V2A, 4)])).toEqual([
      { productId: P1, variantId: V1, requested: 2, available: 1 },
    ]);
    expect(t.saveCount()).toBe(0);
    expect([(await t.row(held))?.version, (await t.row(free))?.version]).toEqual(versions);
    expect([await on(t, held), await on(t, free)]).toEqual([
      [2, 2, 1],
      [0, 0, 0],
    ]);
  });

  it("answers nothing when every line fits", async () => {
    const t = buildCommitApp();
    await seed(t, 1, V1, W1, 3);
    expect(await ask(t, [units(P1, V1, 3)])).toEqual([]);
    expect(t.saveCount()).toBe(0);
  });

  it("refuses a bad input as the hold does", async () => {
    const t = buildCommitApp();
    await seed(t, 1, V1, W1, 5);
    await expect(ask(t, [units(P1, V1, 0)])).rejects.toBeInstanceOf(ValidationError);
  });
});
