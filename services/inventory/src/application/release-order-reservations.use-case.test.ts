import { ConcurrencyError, ValidationError } from "@platform/utils";
import { beforeEach, describe, expect, it } from "vitest";
import { buildCommitApp } from "../testing/commit-app";
import { fid, P1, P2, TENANT_A, V1, V2A, W1 } from "../testing/stock-fixtures";
import { ReleaseOrderReservations } from "./release-order-reservations.use-case";

beforeEach(() => {
  expect.hasAssertions();
});

const ORDER = fid(0x700);
const OTHER_ORDER = fid(0x701);
const F1 = fid(0x801);

function release(t: ReturnType<typeof buildCommitApp>) {
  return new ReleaseOrderReservations({
    items: t.app.items,
    idGenerator: t.app.deps.idGenerator,
    clock: t.app.deps.clock,
  });
}

describe("ReleaseOrderReservations", () => {
  it("releases only the remainder after a partial commit (5 reserved, 3 committed → releases 2)", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 5 },
    ]);
    await t.commit.executeIn(
      {
        tenantId: TENANT_A,
        fulfillmentOrderId: F1,
        orderRef: ORDER,
        lines: [{ lineRef: "a", productId: P1, variantId: V1, quantity: 3 }],
      },
      undefined,
    );

    const result = await release(t).executeIn(
      { tenantId: TENANT_A, orderRef: ORDER, productIds: [P1] },
      undefined,
    );

    expect(result).toEqual({ ok: true, value: { released: 1, units: 2 } });
    const stored = await t.row(id);
    expect([stored?.stockLevel.onHand, stored?.stockLevel.reserved]).toEqual([7, 0]);
    expect(stored?.reservations).toHaveLength(0);
  });

  it("releases across rows and products, one save per row, ascending item order, other orders untouched", async () => {
    const t = buildCommitApp();
    const b = await t.seedRow(2, { productId: P1, warehouseId: W1, variantId: null }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);
    const a = await t.seedRow(1, { productId: P1, warehouseId: fid(0x102), variantId: V1 }, 10, [
      { reference: ORDER, quantity: 1 },
      { reference: OTHER_ORDER, quantity: 4 },
    ]);
    const c = await t.seedRow(3, { productId: P2, warehouseId: W1, variantId: V2A }, 10, [
      { reference: ORDER, quantity: 3 },
    ]);
    const saved: string[] = [];
    const spying = new ReleaseOrderReservations({
      items: Object.assign(Object.create(t.app.items), {
        save: async (item: { id: { toString(): string } }, tenantId: string, tx: unknown) => {
          saved.push(item.id.toString());
          await t.app.items.save(item as never, tenantId, tx);
        },
      }),
      idGenerator: t.app.deps.idGenerator,
      clock: t.app.deps.clock,
    });

    const result = await spying.executeIn(
      { tenantId: TENANT_A, orderRef: ORDER, productIds: [P2, P1, P1] },
      undefined,
    );

    expect(result).toEqual({ ok: true, value: { released: 3, units: 6 } });
    expect(saved).toEqual([a, b, c]); // products P1 (a, b ascending by item id) then P2
    expect((await t.row(a))?.reservations.map((r) => r.reference)).toEqual([OTHER_ORDER]);
    expect((await t.row(a))?.stockLevel.reserved).toBe(4);
    expect((await t.row(b))?.stockLevel.reserved).toBe(0);
    expect((await t.row(c))?.stockLevel.reserved).toBe(0);
  });

  it("holding nothing is {released: 0, units: 0} and saves nothing", async () => {
    const t = buildCommitApp();
    await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: OTHER_ORDER, quantity: 2 },
    ]);
    const result = await release(t).executeIn(
      { tenantId: TENANT_A, orderRef: ORDER, productIds: [P1] },
      undefined,
    );
    expect(result).toEqual({ ok: true, value: { released: 0, units: 0 } });
    expect(t.saveCount()).toBe(0);
  });

  it("a CAS conflict escapes so the caller's transaction rolls back", async () => {
    const t = buildCommitApp();
    const id = await t.seedRow(1, { productId: P1, warehouseId: W1, variantId: V1 }, 10, [
      { reference: ORDER, quantity: 2 },
    ]);
    const racing = new ReleaseOrderReservations({
      items: Object.assign(Object.create(t.app.items), {
        save: () => Promise.reject(new ConcurrencyError("modified concurrently")),
      }),
      idGenerator: t.app.deps.idGenerator,
      clock: t.app.deps.clock,
    });

    await expect(
      racing.executeIn({ tenantId: TENANT_A, orderRef: ORDER, productIds: [P1] }, undefined),
    ).rejects.toBeInstanceOf(ConcurrencyError);
    expect((await t.row(id))?.stockLevel.reserved).toBe(2);
  });

  it("a read failure rejects instead of reporting nothing released", async () => {
    const t = buildCommitApp();
    const failing = new ReleaseOrderReservations({
      items: Object.assign(Object.create(t.app.items), {
        findByProduct: () => Promise.reject(new Error("read failed")),
      }),
      idGenerator: t.app.deps.idGenerator,
      clock: t.app.deps.clock,
    });
    await expect(
      failing.executeIn({ tenantId: TENANT_A, orderRef: ORDER, productIds: [P1] }, undefined),
    ).rejects.toThrow("read failed");
  });

  it("refuses an empty tenant or order ref before reading", async () => {
    const t = buildCommitApp();
    for (const bad of [
      { tenantId: "", orderRef: ORDER, productIds: [P1] },
      { tenantId: TENANT_A, orderRef: "", productIds: [P1] },
    ]) {
      const result = await release(t).executeIn(bad, undefined);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBeInstanceOf(ValidationError);
    }
    expect(t.calls).toEqual([]);
  });
});
