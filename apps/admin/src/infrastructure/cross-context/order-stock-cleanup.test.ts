import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import type { FulfillmentOrder } from "@platform/fulfillment";
import { wireInventory, type WiredInventory } from "@platform/inventory";
import type { Order } from "@platform/orders";
import { ConcurrencyError, type Logger } from "@platform/utils";
import {
  createStockCleanupRunner,
  OrderStockCleanup,
  type OrderStockCleanupDeps,
} from "./order-stock-cleanup";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "00000000-0000-4000-8000-0000000000a1";
const ORDER = "00000000-0000-4000-8000-000000000b01";
const F1 = "00000000-0000-4000-8000-000000000f01";
const F2 = "00000000-0000-4000-8000-000000000f02";
const P1 = "00000000-0000-4000-8000-000000000c01";
const V1 = "00000000-0000-4000-8000-000000000d01";
const V2 = "00000000-0000-4000-8000-000000000d02";
const LINE_A = "00000000-0000-4000-8000-000000000a0a";
const LINE_B = "00000000-0000-4000-8000-000000000a0b";
const WH = "00000000-0000-4000-8000-0000000000e1";
const clock: Clock = { now: () => new Date("2026-12-13T10:00:00.000Z") };

interface FakeItem {
  readonly orderItemRef?: string;
  readonly variantRef?: string;
  readonly quantity: number;
  readonly productId?: string;
}

function fulfilment(
  id: string,
  items: readonly FakeItem[],
  dispatchedAt: Date | undefined,
  orderRef = ORDER,
): FulfillmentOrder {
  return {
    id: { toString: () => id },
    orderRef,
    dispatchedAt,
    items: items.map((item) => ({
      productRef: { value: item.productId ?? P1 },
      quantity: item.quantity,
      orderItemRef: item.orderItemRef,
      variantRef: item.variantRef,
    })),
  } as unknown as FulfillmentOrder;
}

const at = (hour: number) => new Date(`2026-12-13T0${hour}:00:00.000Z`);

function orderOf(lines: readonly { productId: string; variantRef?: string; id?: string }[]): Order {
  return {
    items: lines.map((line, index) => ({
      id: { toString: () => line.id ?? `00000000-0000-4000-8000-0000000001${index}0` },
      snapshot: { productId: line.productId, variantRef: line.variantRef ?? null },
    })),
    history: [],
  } as unknown as Order;
}

function silentLogger() {
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: vi.fn() };
  log.child.mockReturnValue(log);
  return log as unknown as Logger & {
    warn: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
  };
}

interface Options {
  readonly fulfilments?: readonly FulfillmentOrder[];
  readonly order?: Order | null;
  readonly ledgerRows?: Readonly<Record<string, number>>;
  readonly exists?: boolean;
  readonly open?: boolean;
}

/** The REAL in-memory Inventory (commit, release, ledger, rollback-capable tenant UoW) behind recording fakes. */
function world(options: Options = {}) {
  let n = 0;
  const idGenerator: IdGenerator = { generate: () => `inv-id-${(n += 1)}` };
  const inventory: WiredInventory = wireInventory({
    serializer: new InMemoryEventSerializer(),
    idGenerator,
    clock,
  });
  const calls: string[] = [];
  const logger = silentLogger();
  const stored = options.fulfilments ?? [];
  const order =
    options.order === undefined ? orderOf([{ productId: P1, variantRef: V1 }]) : options.order;

  const deps: OrderStockCleanupDeps = {
    fulfilments: {
      findById: (id) => {
        calls.push(`fulfilment:findById:${id}`);
        return Promise.resolve(stored.find((f) => f.id.toString() === id) ?? null);
      },
      findAllByOrderRef: (orderRef) => {
        calls.push("fulfilment:findAllByOrderRef");
        return Promise.resolve(stored.filter((f) => f.orderRef === orderRef));
      },
    },
    orders: {
      findById: () => {
        calls.push("order:findById");
        return Promise.resolve(order);
      },
    },
    ledger: {
      findOrderShipments: (id) => {
        calls.push(`ledger:${id}`);
        return Promise.resolve(Array.from({ length: options.ledgerRows?.[id] ?? 0 }, () => ({})));
      },
    },
    commit: {
      executeIn: (input, tx) => {
        calls.push(`commit:${input.fulfillmentOrderId}`);
        return inventory.commitFulfillmentStock.executeIn(input, tx);
      },
    },
    release: {
      executeIn: (input, tx) => {
        calls.push("release");
        return inventory.releaseOrderReservations.executeIn(input, tx);
      },
    },
    lockOrder: (_tx, _tenant, orderId) => {
      calls.push(`lock:${orderId}`);
      return Promise.resolve({ exists: options.exists ?? true, open: options.open ?? true });
    },
    logger,
  };
  const cleanup = new OrderStockCleanup(deps);
  const run = <T>(work: (tx: unknown) => Promise<T>) =>
    inventory.tenantUnitOfWork.run(TENANT, work);

  async function stock(
    onHand: number,
    reservations: readonly number[],
    variantId: string | undefined = V1,
    productId = P1,
    warehouseId = WH,
  ) {
    const base = { tenantId: TENANT, productId, warehouseId, ...(variantId ? { variantId } : {}) };
    expect((await inventory.inventory.receive({ ...base, quantity: onHand })).status).toBe(200);
    for (const quantity of reservations) {
      const reserved = await inventory.inventory.reserve({ ...base, quantity, reference: ORDER });
      expect(reserved.status).toBe(201);
    }
  }

  async function levels(productId = P1) {
    const rows = await inventory.inventoryItemRepository.findByProduct(productId, TENANT);
    return rows.map((row) => ({
      onHand: row.stockLevel.onHand,
      reserved: row.stockLevel.reserved,
      held: row.reservations.length,
    }));
  }

  async function levelsByVariant(productId = P1) {
    const rows = await inventory.inventoryItemRepository.findByProduct(productId, TENANT);
    return Object.fromEntries(
      rows.map((row) => [
        row.variantRef ?? "none",
        {
          onHand: row.stockLevel.onHand,
          reserved: row.stockLevel.reserved,
          held: row.reservations.length,
        },
      ]),
    );
  }

  const shipments = async () =>
    (
      await inventory.adjustmentLog.list({ first: 100, includeOrderShipments: true }, TENANT)
    ).filter((entry) => entry.kind === "order_shipment");

  return {
    inventory,
    cleanup,
    deps,
    calls,
    logger,
    run,
    stock,
    levels,
    levelsByVariant,
    shipments,
  };
}

describe("OrderStockCleanup.cleanupOrder", () => {
  it("locks the order FIRST, before any read of fulfilments, lines or the ledger", async () => {
    const w = world({ fulfilments: [fulfilment(F1, [{ quantity: 1, variantRef: V1 }], at(1))] });
    await w.stock(5, [1]);

    await w.run((tx) => w.cleanup.cleanupOrder(TENANT, ORDER, tx));

    expect(w.calls[0]).toBe(`lock:${ORDER}`);
    expect(w.calls.indexOf("order:findById")).toBeGreaterThan(0);
    expect(w.calls.indexOf("fulfilment:findAllByOrderRef")).toBeGreaterThan(0);
  });

  it("commits what shipped, then releases only the remainder: on hand falls, available is not inflated", async () => {
    const w = world({ fulfilments: [fulfilment(F1, [{ quantity: 3, variantRef: V1 }], at(1))] });
    await w.stock(10, [5]);
    expect(await w.levels()).toEqual([{ onHand: 10, reserved: 5, held: 1 }]);

    const outcome = await w.run((tx) => w.cleanup.cleanupOrder(TENANT, ORDER, tx));

    expect(outcome).toMatchObject({ released: 1, units: 2 });
    // 3 shipped units left the shelf; the 2 unshipped ones went back to available (10 - 3 = 7 on hand, none held)
    expect(await w.levels()).toEqual([{ onHand: 7, reserved: 0, held: 0 }]);
    expect(await w.shipments()).toHaveLength(1);
    expect(w.calls.indexOf("commit:" + F1)).toBeLessThan(w.calls.indexOf("release"));
  });

  it("two dispatched fulfilments of one order are both committed, oldest dispatch first", async () => {
    const w = world({
      fulfilments: [
        fulfilment(F2, [{ quantity: 3, variantRef: V1 }], at(2)),
        fulfilment(F1, [{ quantity: 2, variantRef: V1 }], at(1)),
      ],
    });
    await w.stock(10, [5]);

    const outcome = await w.run((tx) => w.cleanup.cleanupOrder(TENANT, ORDER, tx));

    expect(w.calls.filter((c) => c.startsWith("commit:"))).toEqual([
      `commit:${F1}`,
      `commit:${F2}`,
    ]);
    expect(outcome).toMatchObject({ released: 0, units: 0 });
    expect(await w.levels()).toEqual([{ onHand: 5, reserved: 0, held: 0 }]);
    expect(await w.shipments()).toHaveLength(2);
  });

  it("an UNMARKED ledger-less historical fulfilment is never committed: its reservation is released whole", async () => {
    const w = world({
      fulfilments: [fulfilment(F1, [{ quantity: 3, variantRef: V1 }], undefined)],
    });
    await w.stock(10, [3]);

    const outcome = await w.run((tx) => w.cleanup.cleanupOrder(TENANT, ORDER, tx));

    expect(w.calls.some((c) => c.startsWith("commit:"))).toBe(false);
    expect(outcome).toMatchObject({ commits: [], released: 1, units: 3 });
    expect(await w.levels()).toEqual([{ onHand: 10, reserved: 0, held: 0 }]);
    expect(await w.shipments()).toHaveLength(0);
  });

  it("a fulfilment with a ledger row but no dispatched_at (hand-seeded) IS included", async () => {
    const w = world({
      fulfilments: [fulfilment(F1, [{ quantity: 2, variantRef: V1 }], undefined)],
      ledgerRows: { [F1]: 1 },
    });
    await w.stock(10, [2]);

    await w.run((tx) => w.cleanup.cleanupOrder(TENANT, ORDER, tx));

    expect(w.calls).toContain(`commit:${F1}`);
    expect(await w.levels()).toEqual([{ onHand: 8, reserved: 0, held: 0 }]);
  });

  it("repeated entries of the same order line get distinct line:<i>:<ref> identities and resolve to one row", async () => {
    const w = world({
      fulfilments: [
        fulfilment(
          F1,
          [
            { quantity: 2, variantRef: V1, orderItemRef: "oi-1" },
            { quantity: 3, variantRef: V1, orderItemRef: "oi-1" },
          ],
          at(1),
        ),
      ],
    });
    await w.stock(10, [5]);
    const seen: string[] = [];
    const real = w.deps.commit.executeIn;
    const spy = new OrderStockCleanup({
      ...w.deps,
      commit: {
        executeIn: (input, tx) => {
          seen.push(...input.lines.map((l) => l.lineRef));
          return real(input, tx);
        },
      },
    });

    await w.run((tx) => spy.cleanupOrder(TENANT, ORDER, tx));

    expect(seen).toEqual(["line:0:oi-1", "line:1:oi-1"]);
    expect(await w.levels()).toEqual([{ onHand: 5, reserved: 0, held: 0 }]);
    expect(await w.shipments()).toHaveLength(1);
  });

  it("a legacy item without refs is named line:<i>:legacy and resolves its variant from the order's lines", async () => {
    const w = world({ fulfilments: [fulfilment(F1, [{ quantity: 2 }], at(1))] });
    await w.stock(10, [2]);
    const seen: { lineRef: string; variantId?: string | undefined }[] = [];
    const real = w.deps.commit.executeIn;
    const spy = new OrderStockCleanup({
      ...w.deps,
      commit: {
        executeIn: (input, tx) => {
          seen.push(...input.lines);
          return real(input, tx);
        },
      },
    });

    await w.run((tx) => spy.cleanupOrder(TENANT, ORDER, tx));

    expect(seen).toEqual([{ lineRef: "line:0:legacy", productId: P1, quantity: 2 }]);
    expect(await w.levels()).toEqual([{ onHand: 8, reserved: 0, held: 0 }]);
  });

  it("a second run is a no-op: the ledger already has the shipment and nothing is held", async () => {
    const w = world({ fulfilments: [fulfilment(F1, [{ quantity: 3, variantRef: V1 }], at(1))] });
    await w.stock(10, [3]);
    await w.run((tx) => w.cleanup.cleanupOrder(TENANT, ORDER, tx));

    const again = await w.run((tx) => w.cleanup.cleanupOrder(TENANT, ORDER, tx));

    expect(again).toMatchObject({ released: 0, units: 0 });
    expect(await w.levels()).toEqual([{ onHand: 7, reserved: 0, held: 0 }]);
    expect(await w.shipments()).toHaveLength(1);
  });

  it("an order that does not exist is skipped and releases NOTHING", async () => {
    const w = world({
      exists: false,
      fulfilments: [fulfilment(F1, [{ quantity: 3, variantRef: V1 }], at(1))],
    });
    await w.stock(10, [3]);

    const outcome = await w.run((tx) => w.cleanup.cleanupOrder(TENANT, ORDER, tx));

    expect(outcome).toEqual({ skipped: "order_not_found" });
    expect(w.calls).toEqual([`lock:${ORDER}`]);
    expect(await w.levels()).toEqual([{ onHand: 10, reserved: 3, held: 1 }]);
  });

  it("a failure in the SECOND commit rolls the first commit back too: stock and reservations unchanged", async () => {
    const w = world({
      fulfilments: [
        fulfilment(F1, [{ quantity: 2, variantRef: V1 }], at(1)),
        fulfilment(F2, [{ quantity: 3, variantRef: V1 }], at(2)),
      ],
    });
    await w.stock(10, [5]);
    const real = w.deps.commit.executeIn;
    const failing = new OrderStockCleanup({
      ...w.deps,
      commit: {
        executeIn: (input, tx) =>
          input.fulfillmentOrderId === F2 ? Promise.reject(new Error("boom")) : real(input, tx),
      },
    });

    await expect(w.run((tx) => failing.cleanupOrder(TENANT, ORDER, tx))).rejects.toThrow("boom");

    expect(await w.levels()).toEqual([{ onHand: 10, reserved: 5, held: 1 }]);
    expect(await w.shipments()).toHaveLength(0);
  });

  it("a failing release rolls the commits back too (nothing half-done)", async () => {
    const w = world({ fulfilments: [fulfilment(F1, [{ quantity: 2, variantRef: V1 }], at(1))] });
    await w.stock(10, [5]);
    const failing = new OrderStockCleanup({
      ...w.deps,
      release: { executeIn: () => Promise.reject(new Error("release failed")) },
    });

    await expect(w.run((tx) => failing.cleanupOrder(TENANT, ORDER, tx))).rejects.toThrow(
      "release failed",
    );

    expect(await w.levels()).toEqual([{ onHand: 10, reserved: 5, held: 1 }]);
    expect(await w.shipments()).toHaveLength(0);
  });

  it("a refused commit Result is thrown, never returned as an outcome", async () => {
    const w = world({ fulfilments: [fulfilment(F1, [{ quantity: 2, variantRef: V1 }], at(1))] });
    await w.stock(10, [2]);
    const refusing = new OrderStockCleanup({
      ...w.deps,
      commit: {
        executeIn: () =>
          Promise.resolve({ ok: false, error: new Error("invalid commit") } as never),
      },
    });

    await expect(w.run((tx) => refusing.cleanupOrder(TENANT, ORDER, tx))).rejects.toThrow(
      "invalid commit",
    );
  });

  it("a shortfall is reported with ids and quantities only", async () => {
    const w = world({ fulfilments: [fulfilment(F1, [{ quantity: 4, variantRef: V1 }], at(1))] });
    await w.stock(10, [2]);

    await w.run((tx) => w.cleanup.cleanupOrder(TENANT, ORDER, tx));

    expect(w.logger.warn).toHaveBeenCalledWith(
      "inventory.shipment_commit.shortfall",
      expect.objectContaining({
        orderId: ORDER,
        fulfillmentOrderId: F1,
        requested: 4,
        committed: 2,
      }),
    );
    const logged = JSON.stringify(w.logger.warn.mock.calls);
    expect(logged).not.toMatch(/@|customer/i);
  });
});

describe("the order line's variant fallback (item has orderItemRef but no variantRef)", () => {
  /** One product P1 with two variants; line A is V1, line B is V2; both hold reservations under the order. */
  const twoVariantOrder = () =>
    orderOf([
      { productId: P1, variantRef: V1, id: LINE_A },
      { productId: P1, variantRef: V2, id: LINE_B },
    ]);

  async function stocked(w: ReturnType<typeof world>) {
    await w.stock(10, [3], V1);
    await w.stock(10, [4], V2);
  }

  it("cleanupOrder: a ref-only item resolves ITS line's variant, commits exactly it and releases the rest", async () => {
    const w = world({
      order: twoVariantOrder(),
      fulfilments: [fulfilment(F1, [{ quantity: 2, orderItemRef: LINE_A }], at(1))],
    });
    await stocked(w);

    await w.run((tx) => w.cleanup.cleanupOrder(TENANT, ORDER, tx));

    expect(await w.levelsByVariant()).toEqual({
      [V1]: { onHand: 8, reserved: 0, held: 0 },
      [V2]: { onHand: 10, reserved: 0, held: 0 },
    });
    expect(await w.shipments()).toHaveLength(1);
    expect(w.logger.warn).not.toHaveBeenCalledWith(
      "inventory.shipment_commit.ambiguous_variant",
      expect.anything(),
    );
  });

  it("commitDispatchedById: the same ref-only item commits its line's variant (and only it)", async () => {
    const w = world({
      order: twoVariantOrder(),
      fulfilments: [fulfilment(F1, [{ quantity: 2, orderItemRef: LINE_B }], at(1))],
    });
    await stocked(w);

    const outcome = await w.run((tx) => w.cleanup.commitDispatchedById(TENANT, F1, tx));

    expect("result" in outcome && outcome.result.outcomes[0]).toMatchObject({
      variantId: V2,
      reason: "committed",
      committed: 2,
    });
    expect(await w.levelsByVariant()).toEqual({
      [V1]: { onHand: 10, reserved: 3, held: 1 },
      [V2]: { onHand: 8, reserved: 2, held: 1 },
    });
  });

  it("an item with a persisted variantRef keeps it, whatever its line says", async () => {
    const w = world({
      order: twoVariantOrder(),
      fulfilments: [fulfilment(F1, [{ quantity: 2, orderItemRef: LINE_A, variantRef: V2 }], at(1))],
    });
    await stocked(w);

    await w.run((tx) => w.cleanup.commitDispatchedById(TENANT, F1, tx));

    expect((await w.levelsByVariant())[V2]).toMatchObject({ onHand: 8 });
    expect((await w.levelsByVariant())[V1]).toMatchObject({ onHand: 10 });
  });

  it("an item whose orderItemRef names a line of ANOTHER product gets no borrowed variant", async () => {
    const w = world({
      order: orderOf([
        { productId: P1, variantRef: V1, id: LINE_A },
        { productId: "00000000-0000-4000-8000-000000000c02", variantRef: V2, id: LINE_B },
      ]),
      fulfilments: [fulfilment(F1, [{ quantity: 2, orderItemRef: LINE_B }], at(1))],
    });
    await w.stock(10, [3], V1);
    const seen: { variantId?: string | undefined }[] = [];
    const real = w.deps.commit.executeIn;
    const spy = new OrderStockCleanup({
      ...w.deps,
      commit: {
        executeIn: (input, tx) => {
          seen.push(...input.lines);
          return real(input, tx);
        },
      },
    });

    await w.run((tx) => spy.commitDispatchedById(TENANT, F1, tx));

    expect(seen[0]?.variantId).toBeUndefined();
  });

  it("a genuinely ref-less item on a two-variant product stays refused (ambiguous), and the reservations are still released", async () => {
    const w = world({
      order: twoVariantOrder(),
      fulfilments: [fulfilment(F1, [{ quantity: 2 }], at(1))],
    });
    await stocked(w);

    await w.run((tx) => w.cleanup.cleanupOrder(TENANT, ORDER, tx));

    expect(w.logger.warn).toHaveBeenCalledWith(
      "inventory.shipment_commit.ambiguous_variant",
      expect.objectContaining({ fulfillmentOrderId: F1, productId: P1 }),
    );
    // nothing was debited; the release gave every held unit back
    expect(await w.levelsByVariant()).toEqual({
      [V1]: { onHand: 10, reserved: 0, held: 0 },
      [V2]: { onHand: 10, reserved: 0, held: 0 },
    });
    expect(await w.shipments()).toHaveLength(0);
  });
});

describe("OrderStockCleanup.commitDispatchedById", () => {
  const dispatched = () => fulfilment(F1, [{ quantity: 3, variantRef: V1 }], at(1));

  it("peeks, then locks, then re-reads under the lock, then commits", async () => {
    const w = world({ fulfilments: [dispatched()] });
    await w.stock(10, [3]);

    const outcome = await w.run((tx) => w.cleanup.commitDispatchedById(TENANT, F1, tx));

    expect("result" in outcome && outcome.result.outcomes[0]?.reason).toBe("committed");
    expect(w.calls.slice(0, 4)).toEqual([
      `fulfilment:findById:${F1}`,
      `lock:${ORDER}`,
      `fulfilment:findById:${F1}`,
      "order:findById",
    ]);
    expect(await w.levels()).toEqual([{ onHand: 7, reserved: 0, held: 0 }]);
  });

  it("unknown fulfilment → skipped, no lock, no write", async () => {
    const w = world();
    expect(await w.run((tx) => w.cleanup.commitDispatchedById(TENANT, F1, tx))).toEqual({
      skipped: "fulfilment_not_found",
    });
    expect(w.calls.some((c) => c.startsWith("lock"))).toBe(false);
  });

  it("a payload order that is not the persisted one → order_mismatch, no lock, no write", async () => {
    const w = world({ fulfilments: [dispatched()] });
    await w.stock(10, [3]);

    const outcome = await w.run((tx) =>
      w.cleanup.commitDispatchedById(TENANT, F1, tx, "00000000-0000-4000-8000-000000000b99"),
    );

    expect(outcome).toEqual({ skipped: "order_mismatch" });
    expect(w.calls.some((c) => c.startsWith("lock"))).toBe(false);
    expect(await w.levels()).toEqual([{ onHand: 10, reserved: 3, held: 1 }]);
  });

  it("a matching payload order commits; omitting it (reconciler) commits too", async () => {
    const w = world({ fulfilments: [dispatched()] });
    await w.stock(10, [3]);

    const first = await w.run((tx) => w.cleanup.commitDispatchedById(TENANT, F1, tx, ORDER));
    const second = await w.run((tx) => w.cleanup.commitDispatchedById(TENANT, F1, tx));

    expect("result" in first && first.result.outcomes[0]?.reason).toBe("committed");
    expect("result" in second && second.result.outcomes[0]?.reason).toBe("already_committed");
  });

  it("no such order → order_not_found, nothing committed", async () => {
    const w = world({ fulfilments: [dispatched()], exists: false });
    await w.stock(10, [3]);

    expect(await w.run((tx) => w.cleanup.commitDispatchedById(TENANT, F1, tx))).toEqual({
      skipped: "order_not_found",
    });
    expect(await w.levels()).toEqual([{ onHand: 10, reserved: 3, held: 1 }]);
  });

  it("a fulfilment never marked dispatched is pre_cutover: no stock effect", async () => {
    const w = world({
      fulfilments: [fulfilment(F1, [{ quantity: 3, variantRef: V1 }], undefined)],
    });
    await w.stock(10, [3]);

    expect(await w.run((tx) => w.cleanup.commitDispatchedById(TENANT, F1, tx))).toEqual({
      skipped: "pre_cutover",
    });
    expect(await w.levels()).toEqual([{ onHand: 10, reserved: 3, held: 1 }]);
  });

  it("a shipment after the order was cancelled finds nothing reserved and is reported as an anomaly", async () => {
    const w = world({ fulfilments: [dispatched()], open: false });
    await w.stock(10, []);

    const outcome = await w.run((tx) => w.cleanup.commitDispatchedById(TENANT, F1, tx));

    expect("result" in outcome && outcome.result.outcomes[0]?.reason).toBe("not_reserved");
    expect(w.logger.warn).toHaveBeenCalledWith(
      "inventory.shipment_commit.not_reserved",
      expect.objectContaining({ fulfillmentOrderId: F1 }),
    );
    expect(await w.levels()).toEqual([{ onHand: 10, reserved: 0, held: 0 }]);
  });
});

describe("createStockCleanupRunner", () => {
  function runnerWith(failures: unknown[], maxAttempts?: number) {
    const queue = [...failures];
    let attempts = 0;
    const transactions: unknown[] = [];
    const tenantUnitOfWork = {
      run: <T>(_tenant: string, work: (tx: unknown) => Promise<T>) => {
        const tx = { n: transactions.length };
        transactions.push(tx);
        return work(tx);
      },
    };
    const cleanup = {
      cleanupOrder: () => {
        attempts += 1;
        const failure = queue.shift();
        if (failure !== undefined) return Promise.reject(failure as Error);
        return Promise.resolve({ commits: [], released: 0, units: 0 });
      },
    };
    return {
      runner: createStockCleanupRunner({
        tenantUnitOfWork,
        cleanup,
        ...(maxAttempts === undefined ? {} : { maxAttempts }),
      }),
      attempts: () => attempts,
      transactions,
    };
  }

  it("retries a conflict on a FRESH transaction each time, then succeeds", async () => {
    const r = runnerWith([
      new ConcurrencyError(),
      Object.assign(new Error("x"), { code: "55P03" }),
    ]);

    await expect(r.runner.run(TENANT, ORDER)).resolves.toMatchObject({ released: 0 });

    expect(r.attempts()).toBe(3);
    expect(new Set(r.transactions).size).toBe(3);
  });

  it("gives up after the last attempt and rethrows the conflict", async () => {
    const r = runnerWith([new ConcurrencyError(), new ConcurrencyError(), new ConcurrencyError()]);

    await expect(r.runner.run(TENANT, ORDER)).rejects.toBeInstanceOf(ConcurrencyError);

    expect(r.attempts()).toBe(3);
  });

  it("does not retry a non-retryable error", async () => {
    const r = runnerWith([new Error("CHECK violation")]);

    await expect(r.runner.run(TENANT, ORDER)).rejects.toThrow("CHECK violation");

    expect(r.attempts()).toBe(1);
  });
});
