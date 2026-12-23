import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  LedgerOnlySettlementReader,
  OrderShipmentSettlement,
  PrismaOrderShipmentSettlementReader,
  SHIPMENT_COMMIT_RECONCILE_GROUP,
  shipmentCouldFeedLine,
  type FulfilmentSettlement,
  type OrderShipmentSettlementReader,
  type SettlementOrderLine,
  type SettlementReturnLine,
} from "./order-shipment-settlement";

beforeEach(() => {
  expect.hasAssertions();
});

const TENANT = "tenant-a";
const ORDER = "00000000-0000-4000-8000-0000000000f1";
const TX = { tx: true };
const id = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

const P1 = id(0x01);
const P2 = id(0x02);
const V1 = id(0x11);
const V2 = id(0x12);
const LINE_A = id(0xa1); // P1 / V1
const LINE_B = id(0xa2); // P1 / V1 (a sibling line of the very same pool)
const LINE_C = id(0xa3); // P1 / V2 (a different variant)
const LINE_D = id(0xa4); // P2 / no variant

const ORDER_LINES: readonly SettlementOrderLine[] = [
  { orderItemRef: LINE_A, productRef: P1, variantRef: V1 },
  { orderItemRef: LINE_B, productRef: P1, variantRef: V1 },
  { orderItemRef: LINE_C, productRef: P1, variantRef: V2 },
  { orderItemRef: LINE_D, productRef: P2, variantRef: null },
];

const lineOf = (orderItemRef: string): SettlementReturnLine => {
  const found = ORDER_LINES.find((l) => l.orderItemRef === orderItemRef);
  if (found === undefined) throw new Error("fixture");
  return found;
};

interface FakeItem {
  productRef: string;
  quantity?: number;
  orderItemRef?: string;
  variantRef?: string;
}
interface FakeFulfilment {
  id: string;
  dispatchedAt?: Date;
  items?: FakeItem[];
}

const T0 = new Date("2026-12-01T10:00:00.000Z");
const T1 = new Date("2026-12-01T11:00:00.000Z");

function fulfilment(f: FakeFulfilment) {
  return {
    id: { toString: () => f.id },
    orderRef: ORDER,
    dispatchedAt: f.dispatchedAt,
    items: (f.items ?? [{ productRef: P1, orderItemRef: LINE_A }]).map((item) => ({
      productRef: { value: item.productRef },
      quantity: item.quantity ?? 1,
      ...(item.orderItemRef === undefined ? {} : { orderItemRef: item.orderItemRef }),
      ...(item.variantRef === undefined ? {} : { variantRef: item.variantRef }),
    })),
  };
}

function build(fulfilments: readonly FakeFulfilment[], settled: readonly FulfilmentSettlement[]) {
  const calls: string[] = [];
  const findAllByOrderRefs = vi.fn(async (refs: readonly string[]) => {
    calls.push("fulfilments");
    return new Map<string, unknown[]>([[refs[0] ?? ORDER, fulfilments.map(fulfilment)]]);
  });
  const settlementOf = vi.fn(async (_tenant: string, _ids: readonly string[]) => {
    calls.push("settlement");
    return settled;
  });
  const settlement = new OrderShipmentSettlement({
    fulfilments: { findAllByOrderRefs } as never,
    settlement: { settlementOf } as OrderShipmentSettlementReader,
  });
  return { settlement, calls, findAllByOrderRefs, settlementOf };
}

const read = (
  settlement: OrderShipmentSettlement,
  lines: readonly SettlementReturnLine[],
  aliases: readonly string[] = [ORDER],
) =>
  settlement.pendingFor(
    { tenantId: TENANT, orderRefAliases: aliases, orderLines: ORDER_LINES, lines },
    TX,
  );

const none = (fid: string): FulfilmentSettlement => ({
  id: fid,
  ledgered: false,
  reconciled: false,
});

describe("the reconcile marker group", () => {
  it("is the reconciler's exact key (a drifted constant would read every fulfilment as pending or settled)", () => {
    expect(SHIPMENT_COMMIT_RECONCILE_GROUP).toBe("inventory.shipment-commit.reconcile");
  });
});

describe("OrderShipmentSettlement.pendingFor — which dispatched fulfilments are still unsettled (A2 5.5)", () => {
  it("a fulfilment that was never dispatched is NOT_SHIPPED: not pending, and never even probed", async () => {
    const { settlement, settlementOf } = build([{ id: id(0x501) }], []);
    const result = await read(settlement, [lineOf(LINE_A)]);
    expect(result.pending).toEqual([]);
    expect(result.byLine.get(LINE_A)).toEqual([]);
    expect(settlementOf).not.toHaveBeenCalled();
  });

  it("dispatched with ledger rows is settled; dispatched with a reconcile marker and no ledger is settled (no effect)", async () => {
    const { settlement } = build(
      [
        { id: id(0x501), dispatchedAt: T0 },
        { id: id(0x502), dispatchedAt: T1 },
      ],
      [
        { id: id(0x501), ledgered: true, reconciled: false },
        { id: id(0x502), ledgered: false, reconciled: true },
      ],
    );
    expect((await read(settlement, [lineOf(LINE_A)])).pending).toEqual([]);
  });

  it("dispatched with neither a ledger row nor a marker is PENDING, with its dispatch time", async () => {
    const { settlement } = build([{ id: id(0x501), dispatchedAt: T0 }], [none(id(0x501))]);
    const result = await read(settlement, [lineOf(LINE_A)]);
    expect(result.pending).toEqual([{ id: id(0x501), dispatchedAt: T0 }]);
    expect(result.byLine.get(LINE_A)).toEqual([{ id: id(0x501), dispatchedAt: T0 }]);
  });

  it("a dispatched id the settlement read does not return is NOT settled (a foreign or vanished row never counts as settled)", async () => {
    const { settlement } = build([{ id: id(0x501), dispatchedAt: T0 }], []);
    expect((await read(settlement, [lineOf(LINE_A)])).pending.map((p) => p.id)).toEqual([
      id(0x501),
    ]);
  });

  it("only the DISPATCHED ids are probed, once, in one read", async () => {
    const { settlement, settlementOf } = build(
      [{ id: id(0x501), dispatchedAt: T0 }, { id: id(0x502) }, { id: id(0x503), dispatchedAt: T1 }],
      [none(id(0x501)), none(id(0x503))],
    );
    await read(settlement, [lineOf(LINE_A)]);
    expect(settlementOf).toHaveBeenCalledTimes(1);
    expect(settlementOf).toHaveBeenCalledWith(TENANT, [id(0x501), id(0x503)], TX);
  });

  it("reads the fulfilments over the WHOLE alias set under the caller's tenant and transaction, before the settlement", async () => {
    const upper = ORDER.toUpperCase();
    const { settlement, findAllByOrderRefs, calls } = build(
      [{ id: id(0x501), dispatchedAt: T0 }],
      [none(id(0x501))],
    );
    await read(settlement, [lineOf(LINE_A)], [ORDER, upper]);
    expect(findAllByOrderRefs).toHaveBeenCalledWith([ORDER, upper], TENANT, TX);
    expect(calls).toEqual(["fulfilments", "settlement"]);
  });

  it("lists every pending fulfilment of the order ordered by dispatch time then id, whatever the read order", async () => {
    const { settlement } = build(
      [
        { id: id(0x503), dispatchedAt: T1 },
        { id: id(0x502), dispatchedAt: T0 },
        { id: id(0x501), dispatchedAt: T0 },
      ],
      [none(id(0x501)), none(id(0x502)), none(id(0x503))],
    );
    const result = await read(settlement, [lineOf(LINE_A)]);
    expect(result.pending.map((p) => p.id)).toEqual([id(0x501), id(0x502), id(0x503)]);
  });

  it("no dispatched fulfilment at all: nothing is probed and nothing is pending", async () => {
    const { settlement, settlementOf } = build([], []);
    const result = await read(settlement, [lineOf(LINE_A)]);
    expect(result.pending).toEqual([]);
    expect(settlementOf).not.toHaveBeenCalled();
  });

  it("an unsettled dispatch of a SIBLING line of the same product and variant pool blocks the other line (R2.2: the pool, not the order line id)", async () => {
    const { settlement } = build(
      [{ id: id(0x501), dispatchedAt: T0, items: [{ productRef: P1, orderItemRef: LINE_B }] }],
      [none(id(0x501))],
    );
    const result = await read(settlement, [lineOf(LINE_A)]);
    expect(result.byLine.get(LINE_A)?.map((p) => p.id)).toEqual([id(0x501)]);
  });

  it("an unsettled dispatch of a PROVEN unrelated variant does not block the line (but still lists for its own)", async () => {
    const { settlement } = build(
      [{ id: id(0x501), dispatchedAt: T0, items: [{ productRef: P1, orderItemRef: LINE_C }] }],
      [none(id(0x501))],
    );
    const result = await read(settlement, [lineOf(LINE_A), lineOf(LINE_C)]);
    expect(result.byLine.get(LINE_A)).toEqual([]);
    expect(result.byLine.get(LINE_C)?.map((p) => p.id)).toEqual([id(0x501)]);
    // a pending fulfilment of ANY returned line is in the union
    expect(result.pending.map((p) => p.id)).toEqual([id(0x501)]);
  });

  it("an unsettled dispatch of ANOTHER product never blocks", async () => {
    const { settlement } = build(
      [{ id: id(0x501), dispatchedAt: T0, items: [{ productRef: P2, orderItemRef: LINE_D }] }],
      [none(id(0x501))],
    );
    const result = await read(settlement, [lineOf(LINE_A)]);
    expect(result.byLine.get(LINE_A)).toEqual([]);
    expect(result.pending).toEqual([]);
  });

  it("one fulfilment that is relevant to two returned lines is listed once in the union and under each line", async () => {
    const { settlement } = build(
      [
        {
          id: id(0x501),
          dispatchedAt: T0,
          items: [{ productRef: P1 }],
        },
      ],
      [none(id(0x501))],
    );
    const result = await read(settlement, [lineOf(LINE_A), lineOf(LINE_B)]);
    expect(result.pending.map((p) => p.id)).toEqual([id(0x501)]);
    expect(result.byLine.get(LINE_A)?.map((p) => p.id)).toEqual([id(0x501)]);
    expect(result.byLine.get(LINE_B)?.map((p) => p.id)).toEqual([id(0x501)]);
  });
});

describe("shipmentCouldFeedLine — conservative relevance (R2.2 prefers the explicit variant, then the line snapshot, else unknown)", () => {
  const item = (over: Partial<FakeItem> = {}) => ({
    productRef: { value: over.productRef ?? P1 },
    quantity: 1,
    ...(over.orderItemRef === undefined ? {} : { orderItemRef: over.orderItemRef }),
    ...(over.variantRef === undefined ? {} : { variantRef: over.variantRef }),
  });
  const feeds = (over: Partial<FakeItem>, line: SettlementReturnLine = lineOf(LINE_A)) =>
    shipmentCouldFeedLine(item(over), ORDER_LINES, line);

  it("a different product never feeds", () => {
    expect(feeds({ productRef: P2 })).toBe(false);
  });

  it("a ref-less, variant-less item of the product feeds ANY line of it (unknown blocks)", () => {
    expect(feeds({})).toBe(true);
    expect(feeds({}, lineOf(LINE_C))).toBe(true);
  });

  it("an explicit variant is preferred: a matching one feeds, a different one is proven unrelated", () => {
    expect(feeds({ variantRef: V1 })).toBe(true);
    expect(feeds({ variantRef: V2 })).toBe(false);
  });

  it("without an explicit variant the snapshot of the NAMED order line decides, never the line ref alone", () => {
    expect(feeds({ orderItemRef: LINE_B })).toBe(true); // sibling, same V1 pool
    expect(feeds({ orderItemRef: LINE_C })).toBe(false); // snapshot V2 vs line V1
    expect(feeds({ orderItemRef: LINE_A.toUpperCase() })).toBe(true); // canonical match whatever the case
  });

  it("a named line whose snapshot has NO variant leaves the variant unknown: it blocks", () => {
    expect(feeds({ productRef: P2, orderItemRef: LINE_D }, lineOf(LINE_D))).toBe(true);
  });

  it("conflicting identity fails closed: an explicit variant against a different snapshot variant blocks", () => {
    expect(feeds({ variantRef: V2, orderItemRef: LINE_A })).toBe(true);
    expect(feeds({ variantRef: V1, orderItemRef: LINE_C })).toBe(true);
  });

  it("a named line that is not on the order, or is of another product, fails closed (blocks)", () => {
    expect(feeds({ orderItemRef: id(0xee) })).toBe(true);
    expect(feeds({ orderItemRef: LINE_D })).toBe(true); // names a P2 line but claims P1
  });

  it("a returned line with no proven variant cannot be told apart from any item of its product (blocks)", () => {
    expect(
      feeds({ variantRef: V2 }, { orderItemRef: LINE_A, productRef: P1, variantRef: null }),
    ).toBe(true);
  });
});

describe("PrismaOrderShipmentSettlementReader — the tenant-bound ledger OR reconcile-marker read", () => {
  const rowsOf = (rows: unknown[]) => {
    const queryRaw = vi.fn(async () => rows);
    return { tx: { $queryRaw: queryRaw }, queryRaw };
  };
  const callOf = (queryRaw: ReturnType<typeof vi.fn>) =>
    queryRaw.mock.calls[0] as unknown as [TemplateStringsArray, ...unknown[]];

  it("one statement: the reconciler's exact group key, the tenant predicate on the fulfilment row, the id list as uuid[]", async () => {
    const { tx, queryRaw } = rowsOf([{ id: id(0x501), ledgered: true, reconciled: false }]);

    const result = await new PrismaOrderShipmentSettlementReader().settlementOf(
      TENANT,
      [id(0x501), id(0x502)],
      tx,
    );

    expect(queryRaw).toHaveBeenCalledTimes(1);
    const call = callOf(queryRaw);
    const sql = call[0].join("?");
    expect(call.slice(1)).toEqual([
      SHIPMENT_COMMIT_RECONCILE_GROUP,
      TENANT,
      [id(0x501), id(0x502)],
    ]);
    expect(sql).toContain("a.\"kind\" = 'order_shipment'");
    expect(sql).toContain('a."tenant_id" = fo."tenant_id"');
    expect(sql).toContain('a."fulfillment_order_id" = fo."id"');
    expect(sql).toContain('FROM "platform"."inbox_processed_events" p');
    expect(sql).toContain('p."consumer_group" = ?');
    expect(sql).toContain('p."message_id" = fo."id"');
    expect(sql).toContain('fo."tenant_id" = ?');
    expect(sql).toContain('fo."id" = ANY(?::uuid[])');
    expect(result).toEqual([{ id: id(0x501), ledgered: true, reconciled: false }]);
  });

  it("an empty id list reads nothing", async () => {
    const { tx, queryRaw } = rowsOf([]);
    expect(await new PrismaOrderShipmentSettlementReader().settlementOf(TENANT, [], tx)).toEqual(
      [],
    );
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it("a failed read propagates (an unavailable settlement is never read as 'settled' or 'nothing pending')", async () => {
    const tx = {
      $queryRaw: vi.fn(async () => {
        throw new Error("db down");
      }),
    };
    await expect(
      new PrismaOrderShipmentSettlementReader().settlementOf(TENANT, [id(0x501)], tx),
    ).rejects.toThrow("db down");
  });

  it("a row with a non-boolean flag is not trusted: it reads as not settled", async () => {
    const { tx } = rowsOf([{ id: id(0x501), ledgered: "t", reconciled: 1 }]);
    expect(
      await new PrismaOrderShipmentSettlementReader().settlementOf(TENANT, [id(0x501)], tx),
    ).toEqual([{ id: id(0x501), ledgered: false, reconciled: false }]);
  });
});

describe("LedgerOnlySettlementReader — the in-memory graph has no marker table", () => {
  it("is ledgered when the log holds a shipment row of the fulfilment; never reconciled", async () => {
    const findOrderShipments = vi.fn(async (fulfilmentId: string) =>
      fulfilmentId === id(0x501) ? [{}] : [],
    );
    const reader = new LedgerOnlySettlementReader({ findOrderShipments });
    expect(await reader.settlementOf(TENANT, [id(0x501), id(0x502)], TX)).toEqual([
      { id: id(0x501), ledgered: true, reconciled: false },
      { id: id(0x502), ledgered: false, reconciled: false },
    ]);
    expect(findOrderShipments).toHaveBeenCalledWith(id(0x501), TENANT, TX);
  });
});
