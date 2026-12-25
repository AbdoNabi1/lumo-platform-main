import { ConcurrencyError, ValidationError } from "@platform/utils";
import { beforeEach, describe, expect, it } from "vitest";
import { buildCommitApp } from "../testing/commit-app";
import { fid, P1, P2, TENANT_A, V1, V2A, V2B, W1, W2 } from "../testing/stock-fixtures";
import { ReleaseOrderUnits, type OrderUnits } from "./release-order-units.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

const ORDER = fid(0x700);
const OTHER_ORDER = fid(0x701);

type App = ReturnType<typeof buildCommitApp>;

const release = (t: App, units: readonly OrderUnits[]) =>
  new ReleaseOrderUnits({
    items: t.items,
    idGenerator: t.app.deps.idGenerator,
    clock: t.app.deps.clock,
  }).executeIn({ tenantId: TENANT_A, orderRef: ORDER, units }, undefined);

const units = (
  productId: string,
  variantId: string | null,
  quantity: number,
  stillNeeded: number,
): OrderUnits => ({ productId, variantId, quantity, stillNeeded });

const seed = (
  t: App,
  n: number,
  variantId: string | null,
  held: number,
  at: { readonly productId?: string; readonly warehouseId?: string } = {},
) =>
  t.seedRow(n, { productId: P2, warehouseId: W1, ...at, variantId }, 10, [
    { reference: ORDER, quantity: held },
    { reference: OTHER_ORDER, quantity: 1 },
  ]);

/** Units still held for the order and for the other one, per row. */
const heldOn = async (t: App, id: string) => {
  const stored = await t.row(id);
  const sum = (reference: string) =>
    (stored?.reservations ?? [])
      .filter((r) => r.reference === reference)
      .reduce((total, r) => total + r.quantity.value, 0);
  expect(stored?.stockLevel.onHand).toBe(10);
  expect(stored?.stockLevel.reserved).toBe(sum(ORDER) + sum(OTHER_ORDER));
  return [sum(ORDER), sum(OTHER_ORDER)];
};

describe("ReleaseOrderUnits", () => {
  it.each([
    ["everything asked for", 3, 2, 1, 2],
    ["the whole reservation", 2, 2, 0, 2],
    // "Keep selling" reserved only 2 of 3 units: the 2 the order still needs keep them both.
    ["nothing, when the order needs all it holds", 2, 1, 2, 0],
    ["only what is spare", 3, 2, 2, 1],
    ["nothing, when the units already left stock", 0, 2, 0, 0],
  ])("frees %s", async (_name, held, quantity, stillNeeded, released) => {
    const t = buildCommitApp();
    const row = await t.seedRow(
      1,
      { productId: P1, warehouseId: W1, variantId: V1 },
      10,
      held === 0 ? [] : [{ reference: ORDER, quantity: held }],
    );
    const result = await release(t, [units(P1, V1, quantity, stillNeeded)]);
    expect(result).toEqual({ ok: true, value: { releasedUnits: released } });
    expect((await t.row(row))?.stockLevel.reserved).toBe(held - released);
    expect(t.saveCount()).toBe(released === 0 ? 0 : 1);
  });

  it("two lines of one variant share what is spare, across locations, lowest row first", async () => {
    const t = buildCommitApp();
    const second = await seed(t, 2, V2A, 2, { warehouseId: W2 });
    const first = await seed(t, 1, V2A, 2);
    const result = await release(t, [units(P2, V2A, 2, 0), units(P2, V2A, 1, 1)]);
    expect(result).toEqual({ ok: true, value: { releasedUnits: 3 } });
    expect([await heldOn(t, first), await heldOn(t, second)]).toEqual([
      [0, 1],
      [1, 1],
    ]);
    expect(t.calls.filter((call) => call.startsWith("save:"))).toEqual([
      `save:${first}`,
      `save:${second}`,
    ]);
  });

  it("never touches another variant of the product, nor another order", async () => {
    const t = buildCommitApp();
    const [b, a] = [await seed(t, 1, V2B, 3), await seed(t, 2, V2A, 3)];
    const result = await release(t, [units(P2, V2A, 3, 0), units(P2, V2B, 0, 1)]);
    expect(result).toEqual({ ok: true, value: { releasedUnits: 3 } });
    expect([await heldOn(t, a), await heldOn(t, b)]).toEqual([
      [0, 1],
      [3, 1],
    ]);
  });

  it("an old row without a variant serves the whole product, so every line's need counts against it", async () => {
    const t = buildCommitApp();
    const row = await seed(t, 1, null, 3);
    const result = await release(t, [units(P2, V2A, 2, 0), units(P2, V2B, 0, 2)]);
    expect(result).toEqual({ ok: true, value: { releasedUnits: 1 } });
    expect(await heldOn(t, row)).toEqual([2, 1]);
  });

  it("beside an old row without a variant, a line still never takes another variant's units", async () => {
    const t = buildCommitApp();
    const other = await seed(t, 1, V2B, 2);
    const old = await seed(t, 2, null, 1);
    const result = await release(t, [units(P2, V2A, 2, 0), units(P2, V2B, 0, 0)]);
    expect(result).toEqual({ ok: true, value: { releasedUnits: 1 } });
    expect([await heldOn(t, other), await heldOn(t, old)]).toEqual([
      [2, 1],
      [0, 1],
    ]);
  });

  it("an old line without a variant frees what the product's row holds beyond the order's need", async () => {
    const t = buildCommitApp();
    const row = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 3 },
    ]);
    const result = await release(t, [units(P1, null, 1, 2)]);
    expect(result).toEqual({ ok: true, value: { releasedUnits: 1 } });
    expect((await t.row(row))?.stockLevel.reserved).toBe(2);
  });

  it("saves rows in ascending id across products, whatever order the lines come in", async () => {
    const t = buildCommitApp();
    const late = await seed(t, 2, V1, 1, { productId: P1 });
    const early = await seed(t, 1, V2A, 1);
    await release(t, [units(P1, V1, 1, 0), units(P2, V2A, 1, 0)]);
    expect(t.calls.filter((call) => call.startsWith("save:"))).toEqual([
      `save:${early}`,
      `save:${late}`,
    ]);
  });

  it("reads nothing when no unit is given back", async () => {
    const t = buildCommitApp();
    const result = await release(t, [units(P1, V1, 0, 3)]);
    expect(result).toEqual({ ok: true, value: { releasedUnits: 0 } });
    expect(t.calls).toEqual([]);
  });

  it("a conflict or a failed read escapes, so the caller's transaction rolls back", async () => {
    const t = buildCommitApp();
    await seed(t, 1, V2A, 1);
    t.hooks.beforeSave = () => {
      throw new ConcurrencyError("modified concurrently");
    };
    await expect(release(t, [units(P2, V2A, 1, 0)])).rejects.toBeInstanceOf(ConcurrencyError);
    t.hooks.beforeFind = () => {
      throw new Error("read failed");
    };
    await expect(release(t, [units(P2, V2A, 1, 0)])).rejects.toThrow("read failed");
  });

  it.each([
    ["a negative quantity", units(P1, V1, -1, 0)],
    ["a fraction", units(P1, V1, 1.5, 0)],
    ["a negative need", units(P1, V1, 1, -1)],
  ])("refuses %s before reading", async (_name, bad) => {
    const t = buildCommitApp();
    const result = await release(t, [bad]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBeInstanceOf(ValidationError);
    expect(t.calls).toEqual([]);
  });
});
