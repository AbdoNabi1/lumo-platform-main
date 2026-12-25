import { beforeEach, describe, expect, it } from "vitest";
import type { InventoryAdjustmentAppend } from "../domain/stock-adjustment";
import {
  fid,
  FIXED_NOW,
  P1,
  P2,
  TENANT_A,
  TENANT_B,
  V1,
  V2A,
  W1,
  W2,
} from "../testing/stock-fixtures";
import { InMemoryInventoryAdjustmentLog } from "./in-memory-inventory-adjustment-log";
import { InMemoryTransaction } from "./in-memory-tenant-unit-of-work";

beforeEach(() => {
  expect.hasAssertions();
});

function append(
  n: number,
  overrides: Partial<InventoryAdjustmentAppend> = {},
): InventoryAdjustmentAppend {
  return {
    id: fid(0x300 + n),
    tenantId: TENANT_A,
    itemId: fid(0x200 + n),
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
}

function build(start = FIXED_NOW) {
  let current = start;
  const log = new InMemoryInventoryAdjustmentLog({ clock: { now: () => current } });
  return {
    log,
    setNow: (date: Date) => {
      current = date;
    },
  };
}

describe("InMemoryInventoryAdjustmentLog", () => {
  it("record stamps createdAt from the injected clock", async () => {
    const { log } = build();
    await log.record([append(1)], TENANT_A, {});
    const [row] = await log.list({ first: 10 }, TENANT_A);
    expect(row?.createdAt).toEqual(FIXED_NOW);
    expect(row?.createdAt).not.toBe(FIXED_NOW);
  });

  it("list is newest first with id desc as tie-break at equal createdAt", async () => {
    const { log, setNow } = build();
    await log.record([append(1)], TENANT_A, {});
    await log.record([append(2), append(3)], TENANT_A, {});
    setNow(new Date(FIXED_NOW.getTime() + 1000));
    await log.record([append(4)], TENANT_A, {});
    const rows = await log.list({ first: 10 }, TENANT_A);
    expect(rows.map((row) => row.id)).toEqual([fid(0x304), fid(0x303), fid(0x302), fid(0x301)]);
  });

  it("keyset after-cursor excludes the boundary and pages are disjoint", async () => {
    const { log } = build();
    await log.record([append(1), append(2), append(3), append(4), append(5)], TENANT_A, {});
    const first = await log.list({ first: 2 }, TENANT_A);
    expect(first.map((row) => row.id)).toEqual([fid(0x305), fid(0x304), fid(0x303)]); // first + 1
    const boundary = first[1];
    const second = await log.list(
      {
        first: 2,
        after: { createdAt: boundary?.createdAt.toISOString() ?? "", id: boundary?.id ?? "" },
      },
      TENANT_A,
    );
    expect(second.map((row) => row.id)).toEqual([fid(0x303), fid(0x302), fid(0x301)]);
  });

  it("filters by productId, variantId, warehouseId", async () => {
    const { log } = build();
    await log.record(
      [append(1), append(2, { productRef: P2, variantRef: V2A }), append(3, { warehouseId: W2 })],
      TENANT_A,
      {},
    );
    const ids = async (query: Parameters<typeof log.list>[0]) =>
      (await log.list(query, TENANT_A)).map((row) => row.id).sort();
    expect(await ids({ first: 10, productId: P2 })).toEqual([fid(0x302)]);
    expect(await ids({ first: 10, productId: P1, variantId: V1 })).toEqual([
      fid(0x301),
      fid(0x303),
    ]);
    expect(await ids({ first: 10, warehouseId: W2 })).toEqual([fid(0x303)]);
  });

  it("legacyItemIds adds only null-variant rows of those items", async () => {
    const { log } = build();
    await log.record(
      [
        append(1),
        append(2, { variantRef: null }), // legacy row of item 0x202
        append(3, { variantRef: null }), // legacy row of another item
      ],
      TENANT_A,
      {},
    );
    const rows = await log.list(
      { first: 10, productId: P1, variantId: V1, legacyItemIds: [fid(0x202)] },
      TENANT_A,
    );
    expect(rows.map((row) => row.id).sort()).toEqual([fid(0x301), fid(0x302)]);
    const without = await log.list({ first: 10, productId: P1, variantId: V1 }, TENANT_A);
    expect(without.map((row) => row.id)).toEqual([fid(0x301)]);
  });

  it("tenant B never sees tenant A rows", async () => {
    const { log } = build();
    await log.record([append(1)], TENANT_A, {});
    await log.record([append(2, { tenantId: TENANT_B })], TENANT_B, {});
    expect((await log.list({ first: 10 }, TENANT_B)).map((row) => row.id)).toEqual([fid(0x302)]);
    expect((await log.list({ first: 10 }, TENANT_A)).map((row) => row.id)).toEqual([fid(0x301)]);
  });

  it("record rejects delta 0, negative onHandAfter, reservedAfter above onHandAfter, 201-char note, tenant mismatch", async () => {
    const { log } = build();
    await expect(log.record([append(1, { delta: 0 })], TENANT_A, {})).rejects.toThrow();
    await expect(log.record([append(1, { onHandAfter: -1 })], TENANT_A, {})).rejects.toThrow();
    await expect(log.record([append(1, { reservedAfter: 6 })], TENANT_A, {})).rejects.toThrow();
    await expect(
      log.record([append(1, { note: "x".repeat(201) })], TENANT_A, {}),
    ).rejects.toThrow();
    await expect(log.record([append(1)], TENANT_B, {})).rejects.toThrow();
    expect(await log.list({ first: 10 }, TENANT_A)).toEqual([]);
  });

  it("record without a tx argument does not compile (@ts-expect-error)", async () => {
    const { log } = build();
    // @ts-expect-error `tx` is a required positional argument (history shares the stock transaction)
    await log.record([append(1)], TENANT_A);
    expect(await log.list({ first: 10 }, TENANT_A)).toHaveLength(1);
  });

  it("rollback removes exactly the rows appended through the transaction", async () => {
    const { log } = build();
    const tx = new InMemoryTransaction();
    await log.record([append(1)], TENANT_A, undefined);
    await log.record([append(2), append(3)], TENANT_A, tx);
    await log.record([append(4)], TENANT_A, {}); // another execution
    expect(await log.list({ first: 10 }, TENANT_A)).toHaveLength(4);

    tx.rollback();

    expect((await log.list({ first: 10 }, TENANT_A)).map((row) => row.id).sort()).toEqual([
      fid(0x301),
      fid(0x304),
    ]);
  });
});

describe("InMemoryInventoryAdjustmentLog order_shipment claim", () => {
  const shipment = (n: number, overrides: Partial<InventoryAdjustmentAppend> = {}) =>
    append(n, {
      kind: "order_shipment",
      delta: -2,
      onHandAfter: 3,
      actorId: null,
      orderRef: fid(0x401),
      fulfillmentOrderId: fid(0x501),
      itemId: fid(0x201),
      ...overrides,
    });

  it("claim inserts the first row (true) and refuses a second for the same tenant+fulfilment+item (false)", async () => {
    const { log } = build();
    expect(await log.claimOrderShipment(shipment(1), TENANT_A, {})).toBe(true);
    expect(await log.claimOrderShipment(shipment(2), TENANT_A, {})).toBe(false);
    const rows = await log.findOrderShipments(fid(0x501), TENANT_A, {});
    expect(rows.map((row) => row.id)).toEqual([fid(0x301)]);
  });

  it("claim allows another item, another fulfilment and another tenant", async () => {
    const { log } = build();
    expect(await log.claimOrderShipment(shipment(1), TENANT_A, {})).toBe(true);
    expect(await log.claimOrderShipment(shipment(2, { itemId: fid(0x202) }), TENANT_A, {})).toBe(
      true,
    );
    expect(
      await log.claimOrderShipment(shipment(3, { fulfillmentOrderId: fid(0x502) }), TENANT_A, {}),
    ).toBe(true);
    expect(await log.claimOrderShipment(shipment(4, { tenantId: TENANT_B }), TENANT_B, {})).toBe(
      true,
    );
    expect(await log.findOrderShipments(fid(0x501), TENANT_A, {})).toHaveLength(2);
    expect(await log.findOrderShipments(fid(0x501), TENANT_B, {})).toHaveLength(1);
  });

  it("a reused history-row id is a failure, never 'already claimed'", async () => {
    const { log } = build();
    await log.claimOrderShipment(shipment(1), TENANT_A, {});
    await expect(
      log.claimOrderShipment(shipment(1, { itemId: fid(0x202) }), TENANT_A, {}),
    ).rejects.toThrow(/already exists/);
  });

  it("claim rejects non-shipment kinds and tenant mismatches", async () => {
    const { log } = build();
    await expect(log.claimOrderShipment(append(1), TENANT_A, {})).rejects.toThrow();
    await expect(log.claimOrderShipment(shipment(1), TENANT_B, {})).rejects.toThrow();
    expect(await log.findOrderShipments(fid(0x501), TENANT_A, {})).toEqual([]);
  });

  it("a rolled-back claim leaves no row and the key can be claimed again", async () => {
    const { log } = build();
    const tx = new InMemoryTransaction();
    expect(await log.claimOrderShipment(shipment(1), TENANT_A, tx)).toBe(true);
    tx.rollback();
    expect(await log.findOrderShipments(fid(0x501), TENANT_A, {})).toEqual([]);
    expect(await log.claimOrderShipment(shipment(2), TENANT_A, {})).toBe(true);
  });

  it("findOrderShipments returns only order_shipment rows of that fulfilment and tenant, oldest first", async () => {
    const { log, setNow } = build();
    await log.record([append(9)], TENANT_A, {});
    await log.claimOrderShipment(shipment(2, { itemId: fid(0x202) }), TENANT_A, {});
    setNow(new Date(FIXED_NOW.getTime() + 1000));
    await log.claimOrderShipment(shipment(1), TENANT_A, {});
    await log.claimOrderShipment(
      shipment(3, { fulfillmentOrderId: fid(0x502), itemId: fid(0x203) }),
      TENANT_A,
      {},
    );
    const rows = await log.findOrderShipments(fid(0x501), TENANT_A, {});
    expect(rows.map((row) => row.id)).toEqual([fid(0x302), fid(0x301)]);
    expect(rows[0]).toMatchObject({
      orderRef: fid(0x401),
      fulfillmentOrderId: fid(0x501),
      actorId: null,
    });
  });

  it("list excludes order_shipment rows by default, with includeOrderShipments=false, and returns them on opt-in", async () => {
    const { log } = build();
    await log.claimOrderShipment(shipment(1), TENANT_A, {});
    await log.record([append(2)], TENANT_A, {});
    const staff = [fid(0x302)];
    expect((await log.list({ first: 10 }, TENANT_A)).map((row) => row.id)).toEqual(staff);
    expect(
      (await log.list({ first: 10, includeOrderShipments: false }, TENANT_A)).map((row) => row.id),
    ).toEqual(staff);
    const all = await log.list({ first: 10, includeOrderShipments: true }, TENANT_A);
    expect(all.map((row) => row.id).sort()).toEqual([fid(0x301), fid(0x302)]);
    expect(all.find((row) => row.id === fid(0x301))).toMatchObject({
      kind: "order_shipment",
      actorId: null,
      reason: "correction",
      orderRef: fid(0x401),
      fulfillmentOrderId: fid(0x501),
    });
  });

  it("the exclusion is applied before the page is cut: excluded rows never take a slot of `first`", async () => {
    const { log, setNow } = build();
    // newest three rows are system shipments, the two older ones are staff changes
    await log.record([append(1)], TENANT_A, {});
    setNow(new Date(FIXED_NOW.getTime() + 1000));
    await log.record([append(2)], TENANT_A, {});
    for (const n of [3, 4, 5]) {
      setNow(new Date(FIXED_NOW.getTime() + n * 1000));
      await log.claimOrderShipment(shipment(n, { itemId: fid(0x210 + n) }), TENANT_A, {});
    }
    const page = await log.list({ first: 2 }, TENANT_A);
    expect(page.map((row) => row.id)).toEqual([fid(0x302), fid(0x301)]);
    const optIn = await log.list({ first: 2, includeOrderShipments: true }, TENANT_A);
    expect(optIn.map((row) => row.id)).toEqual([fid(0x305), fid(0x304), fid(0x303)]);
  });

  it("a keyset cursor lands the same way with and without the opt-in (excluded rows are invisible, not skipped)", async () => {
    const { log, setNow } = build();
    await log.record([append(1)], TENANT_A, {});
    setNow(new Date(FIXED_NOW.getTime() + 1000));
    await log.claimOrderShipment(shipment(2), TENANT_A, {});
    setNow(new Date(FIXED_NOW.getTime() + 2000));
    await log.record([append(3)], TENANT_A, {});
    const after = {
      createdAt: new Date(FIXED_NOW.getTime() + 2000).toISOString(),
      id: fid(0x303),
    };
    expect((await log.list({ first: 5, after }, TENANT_A)).map((row) => row.id)).toEqual([
      fid(0x301),
    ]);
    expect(
      (await log.list({ first: 5, after, includeOrderShipments: true }, TENANT_A)).map(
        (row) => row.id,
      ),
    ).toEqual([fid(0x302), fid(0x301)]);
  });
});

describe("InMemoryInventoryAdjustmentLog order_return", () => {
  const ORDER = fid(0x4ab); // letters, so the upper-case alias is a different string
  const RETURN_A = fid(0x601);
  const RETURN_B = fid(0x602);
  const orderReturn = (n: number, overrides: Partial<InventoryAdjustmentAppend> = {}) =>
    append(n, {
      kind: "order_return",
      reason: "return_restock",
      delta: 2,
      onHandAfter: 7,
      actorId: "staff-1",
      orderRef: ORDER,
      returnRequestId: RETURN_A,
      ...overrides,
    });
  const shipment = (n: number, overrides: Partial<InventoryAdjustmentAppend> = {}) =>
    append(n, {
      kind: "order_shipment",
      delta: -3,
      actorId: null,
      orderRef: ORDER,
      fulfillmentOrderId: fid(0x501),
      ...overrides,
    });

  it("claimOrderReturn: first claim true, the same (return, item) false, another item true, another return true", async () => {
    const { log } = build();
    expect(await log.claimOrderReturn(orderReturn(1), TENANT_A, {})).toBe(true);
    expect(await log.claimOrderReturn(orderReturn(2, { itemId: fid(0x201) }), TENANT_A, {})).toBe(
      false,
    );
    expect(await log.claimOrderReturn(orderReturn(3, { itemId: fid(0x299) }), TENANT_A, {})).toBe(
      true,
    );
    expect(
      await log.claimOrderReturn(orderReturn(4, { returnRequestId: RETURN_B }), TENANT_A, {}),
    ).toBe(true);
    const ledger = await log.findOrderLedger(TENANT_A, [ORDER], {});
    expect(ledger.map((row) => row.id)).toEqual([fid(0x301), fid(0x303), fid(0x304)]);
  });

  it("the claim key is tenant-scoped: another tenant may claim the same (return, item)", async () => {
    const { log } = build();
    expect(await log.claimOrderReturn(orderReturn(1), TENANT_A, {})).toBe(true);
    expect(
      await log.claimOrderReturn(
        orderReturn(2, { tenantId: TENANT_B, itemId: fid(0x201) }),
        TENANT_B,
        {},
      ),
    ).toBe(true);
  });

  it("a reused history-row id is a failure, never 'already claimed'", async () => {
    const { log } = build();
    await log.claimOrderReturn(orderReturn(1), TENANT_A, {});
    await expect(
      log.claimOrderReturn(orderReturn(1, { itemId: fid(0x299) }), TENANT_A, {}),
    ).rejects.toThrow(/already exists/);
  });

  it("UUID identity is canonical: the same (return, item) spelled in another case is a duplicate key ⇒ false and exactly ONE row (blocker 5)", async () => {
    const { log } = build();
    const lower = fid(0x6ab);
    const item = fid(0x2ab);
    expect(
      await log.claimOrderReturn(
        orderReturn(1, { returnRequestId: lower, itemId: item }),
        TENANT_A,
        {},
      ),
    ).toBe(true);
    // fresh, differently cased history id; return id and item id spelled upper-case
    expect(
      await log.claimOrderReturn(
        orderReturn(2, {
          id: fid(0x3cd).toUpperCase(),
          returnRequestId: lower.toUpperCase(),
          itemId: item.toUpperCase(),
        }),
        TENANT_A,
        {},
      ),
    ).toBe(false);
    expect(await log.findOrderLedger(TENANT_A, [ORDER], {})).toHaveLength(1);
  });

  it("an unrelated reused history id in another case is a primary-key failure, never 'already claimed' (blocker 5)", async () => {
    const { log } = build();
    await log.claimOrderReturn(orderReturn(1, { id: fid(0x3ab) }), TENANT_A, {});
    await expect(
      log.claimOrderReturn(
        orderReturn(2, {
          id: fid(0x3ab).toUpperCase(),
          returnRequestId: RETURN_B,
          itemId: fid(0x299),
        }),
        TENANT_A,
        {},
      ),
    ).rejects.toThrow(/already exists/);
    expect(await log.findOrderLedger(TENANT_A, [ORDER], {})).toHaveLength(1);
  });

  it("tenant and order_ref stay EXACT strings: another tenant or an upper-case order_ref is not the same ledger", async () => {
    const { log } = build();
    await log.claimOrderReturn(orderReturn(1), TENANT_A, {});
    expect(await log.findOrderLedger(TENANT_A, [ORDER.toUpperCase()], {})).toEqual([]);
    expect(await log.findOrderLedger(TENANT_B, [ORDER], {})).toEqual([]);
  });

  it("claimOrderReturn rejects other kinds, invalid shapes and tenant mismatches", async () => {
    const { log } = build();
    await expect(log.claimOrderReturn(append(1), TENANT_A, {})).rejects.toThrow(/order_return/);
    await expect(log.claimOrderReturn(shipment(1), TENANT_A, {})).rejects.toThrow();
    await expect(log.claimOrderReturn(orderReturn(1), TENANT_B, {})).rejects.toThrow();
    await expect(
      log.claimOrderReturn(orderReturn(1, { actorId: "\t" }), TENANT_A, {}),
    ).rejects.toThrow();
    await expect(
      log.claimOrderReturn(orderReturn(1, { orderRef: "\n" }), TENANT_A, {}),
    ).rejects.toThrow();
    expect(await log.findOrderLedger(TENANT_A, [ORDER], {})).toEqual([]);
  });

  it("a rolled-back claim leaves no row and the key can be claimed again", async () => {
    const { log } = build();
    const tx = new InMemoryTransaction();
    expect(await log.claimOrderReturn(orderReturn(1), TENANT_A, tx)).toBe(true);
    tx.rollback();
    expect(await log.findOrderLedger(TENANT_A, [ORDER], {})).toEqual([]);
    expect(await log.claimOrderReturn(orderReturn(2, { itemId: fid(0x201) }), TENANT_A, {})).toBe(
      true,
    );
  });

  it("findOrderLedger returns BOTH system kinds only, oldest first with id as tie-break, as copies", async () => {
    const { log, setNow } = build();
    await log.record([append(9)], TENANT_A, {});
    await log.claimOrderReturn(orderReturn(2, { itemId: fid(0x202) }), TENANT_A, {});
    setNow(new Date(FIXED_NOW.getTime() + 1000));
    await log.claimOrderShipment(shipment(1), TENANT_A, {});
    setNow(new Date(FIXED_NOW.getTime() + 2000));
    await log.claimOrderShipment(
      shipment(3, { fulfillmentOrderId: fid(0x502), itemId: fid(0x203) }),
      TENANT_A,
      {},
    );
    const rows = await log.findOrderLedger(TENANT_A, [ORDER], {});
    expect(rows.map((row) => row.id)).toEqual([fid(0x302), fid(0x301), fid(0x303)]);
    expect(rows.map((row) => row.kind)).toEqual([
      "order_return",
      "order_shipment",
      "order_shipment",
    ]);
    expect(rows[0]).toMatchObject({
      returnRequestId: RETURN_A,
      orderRef: ORDER,
      actorId: "staff-1",
    });
    // a returned row is a copy: mutating it never reaches the store
    (rows[0]?.createdAt as Date).setTime(0);
    const again = await log.findOrderLedger(TENANT_A, [ORDER], {});
    expect(again[0]?.createdAt).toEqual(FIXED_NOW);
  });

  it("findOrderLedger matches the EXACT strings given: a case alias is only found when passed", async () => {
    const { log } = build();
    const upper = ORDER.toUpperCase();
    await log.claimOrderShipment(shipment(1, { orderRef: upper }), TENANT_A, {});
    await log.claimOrderReturn(orderReturn(2, { itemId: fid(0x202) }), TENANT_A, {});
    expect((await log.findOrderLedger(TENANT_A, [ORDER], {})).map((row) => row.id)).toEqual([
      fid(0x302),
    ]);
    expect((await log.findOrderLedger(TENANT_A, [upper], {})).map((row) => row.id)).toEqual([
      fid(0x301),
    ]);
    expect(
      (await log.findOrderLedger(TENANT_A, [ORDER, upper], {})).map((row) => row.id).sort(),
    ).toEqual([fid(0x301), fid(0x302)]);
    // padding is never trimmed into a match
    expect(await log.findOrderLedger(TENANT_A, [` ${ORDER}`], {})).toEqual([]);
  });

  it("findOrderLedger is tenant-isolated and ignores empty/blank refs (no refs ⇒ [])", async () => {
    const { log } = build();
    await log.claimOrderReturn(orderReturn(1), TENANT_A, {});
    expect(await log.findOrderLedger(TENANT_B, [ORDER], {})).toEqual([]);
    expect(await log.findOrderLedger(TENANT_A, [], {})).toEqual([]);
    expect(await log.findOrderLedger(TENANT_A, ["", "   "], {})).toEqual([]);
    expect(await log.findOrderLedger(TENANT_A, [ORDER, ""], {})).toHaveLength(1);
  });

  it("includeOrderReturns four-flag matrix: each flag admits only its own kind", async () => {
    const { log } = build();
    await log.claimOrderShipment(shipment(1), TENANT_A, {});
    await log.claimOrderReturn(orderReturn(2, { itemId: fid(0x202) }), TENANT_A, {});
    await log.record([append(3)], TENANT_A, {});
    const ids = async (flags: { includeOrderShipments?: boolean; includeOrderReturns?: boolean }) =>
      (await log.list({ first: 10, ...flags }, TENANT_A)).map((row) => row.id).sort();
    const staff = fid(0x303);
    const ship = fid(0x301);
    const ret = fid(0x302);
    expect(await ids({})).toEqual([staff]);
    expect(await ids({ includeOrderShipments: true })).toEqual([ship, staff]);
    expect(await ids({ includeOrderReturns: true })).toEqual([ret, staff]);
    expect(await ids({ includeOrderShipments: true, includeOrderReturns: true })).toEqual([
      ship,
      ret,
      staff,
    ]);
    expect(await ids({ includeOrderShipments: false, includeOrderReturns: false })).toEqual([
      staff,
    ]);
    // shipments=true NEVER implies returns
    expect(await ids({ includeOrderShipments: true, includeOrderReturns: false })).toEqual([
      ship,
      staff,
    ]);
  });

  it("the return exclusion is applied before the page is cut, with every flag combination (full pages, cursor invisible)", async () => {
    const { log, setNow } = build();
    await log.record([append(1)], TENANT_A, {});
    setNow(new Date(FIXED_NOW.getTime() + 1000));
    await log.record([append(2)], TENANT_A, {});
    for (const n of [3, 4, 5]) {
      setNow(new Date(FIXED_NOW.getTime() + n * 1000));
      await log.claimOrderReturn(
        orderReturn(n, { itemId: fid(0x210 + n), returnRequestId: fid(0x610 + n) }),
        TENANT_A,
        {},
      );
    }
    expect((await log.list({ first: 2 }, TENANT_A)).map((row) => row.id)).toEqual([
      fid(0x302),
      fid(0x301),
    ]);
    // the shipments opt-in does not admit the returns
    expect(
      (await log.list({ first: 2, includeOrderShipments: true }, TENANT_A)).map((row) => row.id),
    ).toEqual([fid(0x302), fid(0x301)]);
    expect(
      (await log.list({ first: 2, includeOrderReturns: true }, TENANT_A)).map((row) => row.id),
    ).toEqual([fid(0x305), fid(0x304), fid(0x303)]);
    const after = { createdAt: new Date(FIXED_NOW.getTime() + 5000).toISOString(), id: fid(0x305) };
    expect((await log.list({ first: 5, after }, TENANT_A)).map((row) => row.id)).toEqual([
      fid(0x302),
      fid(0x301),
    ]);
    expect(
      (await log.list({ first: 5, after, includeOrderReturns: true }, TENANT_A)).map(
        (row) => row.id,
      ),
    ).toEqual([fid(0x304), fid(0x303), fid(0x302), fid(0x301)]);
  });

  it("a kind a later version writes is never listed and does not shorten a page", async () => {
    const { log, setNow } = build();
    await log.record([append(1), append(2)], TENANT_A, {});
    setNow(new Date(FIXED_NOW.getTime() + 1000));
    const later = "later_kind" as InventoryAdjustmentAppend["kind"];
    await log.record([append(3, { kind: later }), append(4, { kind: later })], TENANT_A, {});
    for (const flags of [{}, { includeOrderShipments: true, includeOrderReturns: true }]) {
      const rows = await log.list({ first: 2, ...flags }, TENANT_A);
      expect(rows.map((row) => row.id)).toEqual([fid(0x302), fid(0x301)]);
    }
  });
});

describe("InMemoryInventoryAdjustmentLog order_refund", () => {
  const ORDER = fid(0x4ab);
  const orderRefund = (n: number, overrides: Partial<InventoryAdjustmentAppend> = {}) =>
    append(n, {
      kind: "order_refund",
      reason: "return_restock",
      delta: 2,
      onHandAfter: 7,
      actorId: "staff-1",
      orderRef: ORDER,
      refundRequestId: fid(0x7ab),
      ...overrides,
    });

  it("claims a (refund, item) once whatever the case of its ids; another item or refund claims again", async () => {
    const { log } = build();
    expect(await log.claimOrderRefund(orderRefund(1), TENANT_A, {})).toBe(true);
    const again = orderRefund(2, {
      itemId: orderRefund(1).itemId.toUpperCase(),
      refundRequestId: fid(0x7ab).toUpperCase(),
    });
    expect(await log.claimOrderRefund(again, TENANT_A, {})).toBe(false);
    expect(await log.claimOrderRefund(orderRefund(3, { itemId: fid(0x299) }), TENANT_A, {})).toBe(
      true,
    );
    expect(
      await log.claimOrderRefund(orderRefund(4, { refundRequestId: fid(0x7ac) }), TENANT_A, {}),
    ).toBe(true);
    expect(await log.findOrderLedger(TENANT_A, [ORDER], {})).toHaveLength(3);
  });

  it("a return and a refund with the same id never block each other", async () => {
    const { log } = build();
    const asReturn = orderRefund(1, {
      kind: "order_return",
      refundRequestId: null,
      returnRequestId: fid(0x7ab),
    });
    expect(await log.claimOrderReturn(asReturn, TENANT_A, {})).toBe(true);
    expect(
      await log.claimOrderRefund(orderRefund(2, { itemId: asReturn.itemId }), TENANT_A, {}),
    ).toBe(true);
  });

  it("claims only its own kind", async () => {
    const { log } = build();
    await expect(log.claimOrderRefund(append(1), TENANT_A, {})).rejects.toThrow(/order_refund/);
    await expect(log.claimOrderReturn(orderRefund(1), TENANT_A, {})).rejects.toThrow(
      /order_return/,
    );
  });

  it("the history lists it only when asked, on its own", async () => {
    const { log } = build();
    await log.record([append(1)], TENANT_A, {});
    await log.claimOrderRefund(orderRefund(2), TENANT_A, {});
    const ids = async (flags: object) =>
      (await log.list({ first: 5, ...flags }, TENANT_A)).map((row) => row.id).sort();
    expect(await ids({ includeOrderShipments: true, includeOrderReturns: true })).toEqual([
      fid(0x301),
    ]);
    expect(await ids({ includeOrderRefunds: true })).toEqual([fid(0x301), fid(0x302)]);
  });
});
