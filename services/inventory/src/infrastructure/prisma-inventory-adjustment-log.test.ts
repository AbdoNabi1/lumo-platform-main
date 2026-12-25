import { beforeEach, describe, expect, it } from "vitest";
import type { InventoryAdjustmentAppend } from "../domain/stock-adjustment";
import { createRecordingPrisma } from "../testing/recording-prisma";
import { fid, FIXED_NOW, P1, TENANT_A, TENANT_B, V1, W1 } from "../testing/stock-fixtures";
import { PrismaInventoryAdjustmentLog } from "./prisma-inventory-adjustment-log";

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
    delta: 2,
    onHandAfter: 8,
    reservedAfter: 3,
    actorId: "staff-1",
    note: "recount",
    ...overrides,
  };
}

/** The SQL-level exclusion every default / old-client history read carries (R9): BOTH system kinds. */
const STAFF_KINDS = ["receive", "adjust", "transfer_out", "transfer_in"] as const;
const STAFF_ONLY = { in: [...STAFF_KINDS] };

function row(n: number) {
  return { ...append(n), createdAt: FIXED_NOW };
}

describe("PrismaInventoryAdjustmentLog.record", () => {
  it("record issues ONE createMany with every entry and no createdAt", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.record([append(1), append(2)], TENANT_A, recorder.prisma);

    const calls = recorder.delegateCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.delegate).toBe("inventoryAdjustment");
    expect(calls[0]?.method).toBe("createMany");
    const data = (calls[0]?.args as { data: Record<string, unknown>[] }).data;
    expect(data).toHaveLength(2);
    expect(data.map((entry) => entry["id"])).toEqual([fid(0x301), fid(0x302)]);
    for (const entry of data) {
      expect(Object.keys(entry)).not.toContain("createdAt");
      expect(entry["tenantId"]).toBe(TENANT_A);
    }
  });

  it("record throws when tx is undefined or null and opens no transaction of its own", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await expect(log.record([append(1)], TENANT_A, undefined)).rejects.toThrow(/transaction/);
    await expect(log.record([append(1)], TENANT_A, null)).rejects.toThrow(/transaction/);
    expect(recorder.calls).toEqual([]);
  });

  it("record throws on tenant mismatch before any call", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await expect(log.record([append(1)], TENANT_B, recorder.prisma)).rejects.toThrow();
    await expect(
      log.record([append(1, { delta: 0 })], TENANT_A, recorder.prisma),
    ).rejects.toThrow();
    expect(recorder.calls).toEqual([]);
  });

  it("record with no entries writes nothing", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.record([], TENANT_A, recorder.prisma);
    expect(recorder.calls).toEqual([]);
  });
});

describe("PrismaInventoryAdjustmentLog.list", () => {
  function findManyArgs(recorder: ReturnType<typeof createRecordingPrisma>) {
    const call = recorder.delegateCalls().find((entry) => entry.method === "findMany");
    return call?.args as {
      where: Record<string, unknown>;
      orderBy: unknown;
      take: number;
    };
  }

  it("list inside a tx reuses it", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.list({ first: 10 }, TENANT_A, recorder.prisma);
    expect(recorder.calls.some((call) => call.kind === "transaction")).toBe(false);
    expect(recorder.calls.some((call) => call.kind === "raw")).toBe(false);
    expect(recorder.delegateCalls()).toHaveLength(1);
  });

  it("list outside a tx runs set_config first then findMany", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.list({ first: 10 }, TENANT_A);
    expect(recorder.calls.map((call) => call.kind)).toEqual([
      "transaction",
      "raw",
      "delegate",
      "transaction",
    ]);
    const raw = recorder.calls[1];
    expect(raw?.kind === "raw" && raw.values).toEqual([TENANT_A]);
  });

  it("list where always names tenantId and maps filters to productRef/variantRef/warehouseId", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.list({ first: 10 }, TENANT_A, recorder.prisma);
    expect(findManyArgs(recorder).where).toEqual({ tenantId: TENANT_A, kind: STAFF_ONLY });

    const filtered = createRecordingPrisma();
    await new PrismaInventoryAdjustmentLog({ prisma: filtered.prisma }).list(
      { first: 10, productId: P1, variantId: V1, warehouseId: W1 },
      TENANT_A,
      filtered.prisma,
    );
    expect(findManyArgs(filtered).where).toEqual({
      tenantId: TENANT_A,
      kind: STAFF_ONLY,
      productRef: P1,
      variantRef: V1,
      warehouseId: W1,
    });
  });

  it("the query names the kinds it lists, so a kind this version does not know is never read; each opt-in adds only ITS kind", async () => {
    for (const [query, added] of [
      [{ first: 10 }, []],
      [{ first: 10, includeOrderShipments: false }, []],
      [{ first: 10, includeOrderReturns: false }, []],
      [{ first: 10, includeOrderShipments: false, includeOrderReturns: false }, []],
      [{ first: 10, includeOrderShipments: true }, ["order_shipment"]],
      [{ first: 10, includeOrderShipments: true, includeOrderReturns: false }, ["order_shipment"]],
      [{ first: 10, includeOrderReturns: true }, ["order_return"]],
      [{ first: 10, includeOrderShipments: false, includeOrderReturns: true }, ["order_return"]],
      [
        { first: 10, includeOrderShipments: true, includeOrderReturns: true },
        ["order_shipment", "order_return"],
      ],
    ] as const) {
      const recorder = createRecordingPrisma();
      await new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma }).list(
        query,
        TENANT_A,
        recorder.prisma,
      );
      const args = findManyArgs(recorder);
      expect(args.where).toEqual({
        tenantId: TENANT_A,
        kind: { in: [...STAFF_KINDS, ...added] },
      });
      expect(args.take).toBe(11);
    }
  });

  it("the kind filter composes with the filters and the keyset cursor in ONE where (SQL-level, before pagination)", async () => {
    const recorder = createRecordingPrisma();
    await new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma }).list(
      {
        first: 10,
        productId: P1,
        variantId: V1,
        legacyItemIds: [fid(0x201)],
        warehouseId: W1,
        after: { createdAt: FIXED_NOW.toISOString(), id: fid(0x305) },
      },
      TENANT_A,
      recorder.prisma,
    );
    const args = findManyArgs(recorder);
    expect(args.where).toMatchObject({
      tenantId: TENANT_A,
      kind: STAFF_ONLY,
      productRef: P1,
      warehouseId: W1,
    });
    expect(args.take).toBe(11);
  });

  it("maps order_shipment rows with orderRef and fulfillmentOrderId and a null actor; other rows carry neither key", async () => {
    const shipment = {
      ...row(1),
      kind: "order_shipment",
      delta: -3,
      actorId: null,
      note: null,
      orderRef: fid(0x401),
      fulfillmentOrderId: fid(0x501),
    };
    const staff = { ...row(2), orderRef: null, fulfillmentOrderId: null };
    const recorder = createRecordingPrisma({ "inventoryAdjustment.findMany": [shipment, staff] });
    const [mapped, plain] = await new PrismaInventoryAdjustmentLog({
      prisma: recorder.prisma,
    }).list({ first: 10, includeOrderShipments: true }, TENANT_A, recorder.prisma);
    expect(mapped).toMatchObject({
      kind: "order_shipment",
      actorId: null,
      orderRef: fid(0x401),
      fulfillmentOrderId: fid(0x501),
    });
    expect(Object.keys(plain ?? {})).not.toContain("orderRef");
    expect(Object.keys(plain ?? {})).not.toContain("fulfillmentOrderId");
  });

  it("orderBy is createdAt desc then id desc and take is first+1", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.list({ first: 25 }, TENANT_A, recorder.prisma);
    const args = findManyArgs(recorder);
    expect(args.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    expect(args.take).toBe(26);
  });

  it("keyset where is OR[{createdAt lt}, {createdAt equals and id lt}]", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.list(
      { first: 10, after: { createdAt: FIXED_NOW.toISOString(), id: fid(0x305) } },
      TENANT_A,
      recorder.prisma,
    );
    expect(findManyArgs(recorder).where).toEqual({
      tenantId: TENANT_A,
      kind: STAFF_ONLY,
      AND: [
        {
          OR: [{ createdAt: { lt: FIXED_NOW } }, { createdAt: FIXED_NOW, id: { lt: fid(0x305) } }],
        },
      ],
    });
  });

  it("legacyItemIds where is OR[{variantRef: variantId}, {variantRef: null, itemId in ids}] and still carries tenantId", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.list(
      { first: 10, productId: P1, variantId: V1, legacyItemIds: [fid(0x201), fid(0x202)] },
      TENANT_A,
      recorder.prisma,
    );
    expect(findManyArgs(recorder).where).toEqual({
      tenantId: TENANT_A,
      kind: STAFF_ONLY,
      productRef: P1,
      AND: [
        {
          OR: [{ variantRef: V1 }, { variantRef: null, itemId: { in: [fid(0x201), fid(0x202)] } }],
        },
      ],
    });
  });

  it("maps rows to entries (Date createdAt, null actor/note preserved)", async () => {
    const recorder = createRecordingPrisma({
      "inventoryAdjustment.findMany": [
        row(1),
        { ...row(2), actorId: null, note: null, variantRef: null },
      ],
    });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    const entries = await log.list({ first: 10 }, TENANT_A, recorder.prisma);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.createdAt).toBeInstanceOf(Date);
    expect(entries[0]).toEqual(row(1));
    expect(entries[1]?.actorId).toBeNull();
    expect(entries[1]?.note).toBeNull();
    expect(entries[1]?.variantRef).toBeNull();
  });
});

describe("PrismaInventoryAdjustmentLog order_shipment", () => {
  const shipment = (overrides: Partial<InventoryAdjustmentAppend> = {}) =>
    append(1, {
      kind: "order_shipment",
      delta: -2,
      onHandAfter: 3,
      actorId: null,
      orderRef: fid(0x401),
      fulfillmentOrderId: fid(0x501),
      ...overrides,
    });

  it("record carries orderRef/fulfillmentOrderId only when present", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.record([append(1), shipment({ id: fid(0x399) })], TENANT_A, recorder.prisma);
    const data = (recorder.delegateCalls()[0]?.args as { data: Record<string, unknown>[] }).data;
    expect(Object.keys(data[0] ?? {})).not.toContain("orderRef");
    expect(Object.keys(data[0] ?? {})).not.toContain("fulfillmentOrderId");
    expect(data[1]).toMatchObject({ orderRef: fid(0x401), fulfillmentOrderId: fid(0x501) });
  });

  it("claimOrderShipment issues ONE parameterised INSERT … ON CONFLICT (semantic key) DO NOTHING RETURNING id", async () => {
    const recorder = createRecordingPrisma({ $queryRaw: [{ id: fid(0x301) }] });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    expect(await log.claimOrderShipment(shipment(), TENANT_A, recorder.prisma)).toBe(true);
    expect(recorder.delegateCalls()).toEqual([]);
    expect(recorder.calls).toHaveLength(1);
    const call = recorder.calls[0];
    expect(call?.kind).toBe("raw");
    if (call?.kind !== "raw") return;
    expect(call.sql).toContain('INSERT INTO "inventory"."inventory_adjustments"');
    expect(call.sql).toContain(
      `ON CONFLICT ("tenant_id", "fulfillment_order_id", "item_id") WHERE "kind" = 'order_shipment'`,
    );
    expect(call.sql).toContain("DO NOTHING");
    expect(call.sql).toContain('RETURNING "id"');
    // every value is a bound parameter, never part of the SQL text; the tenant rides in the inserted row
    for (const value of [fid(0x301), TENANT_A, fid(0x201), fid(0x401), fid(0x501)]) {
      expect(call.sql).not.toContain(value);
      expect(call.values).toContain(value);
    }
    expect(call.values).toContain(-2);
  });

  it("claimOrderShipment returns false when the conflict returned no row", async () => {
    const recorder = createRecordingPrisma({ $queryRaw: [] });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    expect(await log.claimOrderShipment(shipment(), TENANT_A, recorder.prisma)).toBe(false);
  });

  it("claimOrderShipment lets a database failure propagate (a reused row id is not 'already claimed')", async () => {
    const recorder = createRecordingPrisma({
      $queryRaw: () => {
        throw new Error(
          'duplicate key value violates unique constraint "inventory_adjustments_pkey"',
        );
      },
    });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await expect(log.claimOrderShipment(shipment(), TENANT_A, recorder.prisma)).rejects.toThrow(
      /inventory_adjustments_pkey/,
    );
  });

  it("claimOrderShipment requires the tx and a valid order_shipment entry, before any statement", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await expect(log.claimOrderShipment(shipment(), TENANT_A, undefined)).rejects.toThrow(
      /transaction/,
    );
    await expect(log.claimOrderShipment(shipment(), TENANT_A, null)).rejects.toThrow(/transaction/);
    await expect(log.claimOrderShipment(shipment(), TENANT_B, recorder.prisma)).rejects.toThrow();
    await expect(log.claimOrderShipment(append(1), TENANT_A, recorder.prisma)).rejects.toThrow();
    await expect(
      log.claimOrderShipment(shipment({ delta: 2 }), TENANT_A, recorder.prisma),
    ).rejects.toThrow();
    expect(recorder.calls).toEqual([]);
  });

  it("findOrderShipments names tenant, kind and fulfilment in the top-level where, oldest first, inside the tx", async () => {
    const recorder = createRecordingPrisma({
      "inventoryAdjustment.findMany": [{ ...shipment(), createdAt: FIXED_NOW }],
    });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    const rows = await log.findOrderShipments(fid(0x501), TENANT_A, recorder.prisma);
    const args = recorder.delegateCalls()[0]?.args as { where: unknown; orderBy: unknown };
    expect(args.where).toEqual({
      tenantId: TENANT_A,
      kind: "order_shipment",
      fulfillmentOrderId: fid(0x501),
    });
    expect(args.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
    expect(recorder.calls.some((call) => call.kind === "transaction")).toBe(false);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "order_shipment", orderRef: fid(0x401), actorId: null });
  });

  it("findOrderShipments requires the tx", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await expect(log.findOrderShipments(fid(0x501), TENANT_A, undefined)).rejects.toThrow(
      /transaction/,
    );
    expect(recorder.calls).toEqual([]);
  });

  it("toEntry omits orderRef/fulfillmentOrderId for staff rows (old equality tests stay green)", async () => {
    const recorder = createRecordingPrisma({
      "inventoryAdjustment.findMany": [{ ...row(1), orderRef: null, fulfillmentOrderId: null }],
    });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    const [entry] = await log.list({ first: 10 }, TENANT_A, recorder.prisma);
    expect(entry).toEqual(row(1));
    expect(Object.keys(entry ?? {})).not.toContain("orderRef");
    // the mock row has no returnRequestId at all (an old row shape): no `undefined` key may appear
    expect(Object.keys(entry ?? {})).not.toContain("returnRequestId");
  });
});

describe("PrismaInventoryAdjustmentLog order_return", () => {
  const RETURN_ID = fid(0x601);
  const ORDER = fid(0x4ab); // letters, so the upper-case alias is a different string
  const orderReturn = (overrides: Partial<InventoryAdjustmentAppend> = {}) =>
    append(1, {
      kind: "order_return",
      reason: "return_restock",
      delta: 2,
      onHandAfter: 9,
      actorId: "staff-1",
      note: null,
      orderRef: ORDER,
      returnRequestId: RETURN_ID,
      ...overrides,
    });

  it("record forwards returnRequestId only when present", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.record([append(1), orderReturn({ id: fid(0x399) })], TENANT_A, recorder.prisma);
    const data = (recorder.delegateCalls()[0]?.args as { data: Record<string, unknown>[] }).data;
    expect(Object.keys(data[0] ?? {})).not.toContain("returnRequestId");
    expect(data[1]).toMatchObject({
      kind: "order_return",
      orderRef: ORDER,
      returnRequestId: RETURN_ID,
      reason: "return_restock",
    });
  });

  it("claimOrderReturn issues ONE parameterised INSERT … ON CONFLICT (return key) WHERE kind = 'order_return' DO NOTHING RETURNING id", async () => {
    const recorder = createRecordingPrisma({ $queryRaw: [{ id: fid(0x301) }] });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    expect(await log.claimOrderReturn(orderReturn(), TENANT_A, recorder.prisma)).toBe(true);
    expect(recorder.delegateCalls()).toEqual([]);
    expect(recorder.calls).toHaveLength(1);
    const call = recorder.calls[0];
    expect(call?.kind).toBe("raw");
    if (call?.kind !== "raw") return;
    expect(call.sql).toContain('INSERT INTO "inventory"."inventory_adjustments"');
    expect(call.sql).toContain(`'order_return'`);
    expect(call.sql).toContain(
      `ON CONFLICT ("tenant_id", "return_request_id", "item_id") WHERE "kind" = 'order_return'`,
    );
    expect(call.sql).toContain("DO NOTHING");
    expect(call.sql).toContain('RETURNING "id"');
    expect(call.sql).toContain('"return_request_id"');
    expect(call.sql).toContain("?::uuid)");
    // every value is a bound parameter, never part of the SQL text
    for (const value of [fid(0x301), TENANT_A, fid(0x201), ORDER, RETURN_ID, "staff-1"]) {
      expect(call.sql).not.toContain(value);
      expect(call.values).toContain(value);
    }
    expect(call.values).toContain(2);
  });

  it("claimOrderReturn returns false only when the conflict returned no row", async () => {
    const recorder = createRecordingPrisma({ $queryRaw: [] });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    expect(await log.claimOrderReturn(orderReturn(), TENANT_A, recorder.prisma)).toBe(false);
  });

  it("claimOrderReturn lets every database failure propagate (PK, CHECK, RLS are never 'already claimed')", async () => {
    for (const message of [
      'duplicate key value violates unique constraint "inventory_adjustments_pkey"',
      'new row violates check constraint "inventory_adjustments_order_return_check"',
      'new row violates row-level security policy for table "inventory_adjustments"',
    ]) {
      const recorder = createRecordingPrisma({
        $queryRaw: () => {
          throw new Error(message);
        },
      });
      const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
      await expect(log.claimOrderReturn(orderReturn(), TENANT_A, recorder.prisma)).rejects.toThrow(
        message,
      );
    }
  });

  it("claimOrderReturn requires the tx and a valid order_return entry, before any statement", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await expect(log.claimOrderReturn(orderReturn(), TENANT_A, undefined)).rejects.toThrow(
      /transaction/,
    );
    await expect(log.claimOrderReturn(orderReturn(), TENANT_A, null)).rejects.toThrow(
      /transaction/,
    );
    await expect(log.claimOrderReturn(orderReturn(), TENANT_B, recorder.prisma)).rejects.toThrow();
    // a non order_return kind is refused (even a valid staff row)
    await expect(log.claimOrderReturn(append(1), TENANT_A, recorder.prisma)).rejects.toThrow(
      /order_return/,
    );
    // CHECK-equivalent domain refusals: blank/tab actor, blank order, no return id, negative delta
    await expect(
      log.claimOrderReturn(orderReturn({ actorId: "\t" }), TENANT_A, recorder.prisma),
    ).rejects.toThrow();
    await expect(
      log.claimOrderReturn(orderReturn({ orderRef: "\n" }), TENANT_A, recorder.prisma),
    ).rejects.toThrow();
    await expect(
      log.claimOrderReturn(orderReturn({ returnRequestId: null }), TENANT_A, recorder.prisma),
    ).rejects.toThrow();
    await expect(
      log.claimOrderReturn(orderReturn({ delta: -1 }), TENANT_A, recorder.prisma),
    ).rejects.toThrow();
    expect(recorder.calls).toEqual([]);
  });

  it("findOrderLedger pins the SQL: tenant predicate, ANY(text[]), the literal kind list the partial index serves, oldest first", async () => {
    const rows = [{ ...orderReturn(), createdAt: FIXED_NOW }];
    const recorder = createRecordingPrisma({ $queryRaw: rows });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    const entries = await log.findOrderLedger(
      TENANT_A,
      [ORDER, ORDER.toUpperCase()],
      recorder.prisma,
    );
    expect(recorder.delegateCalls()).toEqual([]);
    expect(recorder.calls.some((call) => call.kind === "transaction")).toBe(false);
    const call = recorder.calls[0];
    expect(call?.kind).toBe("raw");
    if (call?.kind !== "raw") return;
    expect(call.sql).toContain('FROM "inventory"."inventory_adjustments"');
    expect(call.sql).toContain('"tenant_id" = ?');
    expect(call.sql).toContain('"order_ref" = ANY(?::text[])');
    expect(call.sql).toContain(`"kind" IN ('order_shipment', 'order_return', 'order_refund')`);
    expect(call.sql).toContain('"refund_request_id" AS "refundRequestId"');
    expect(call.sql).toContain('ORDER BY "created_at" ASC, "id" ASC');
    expect(call.sql).toContain('"return_request_id" AS "returnRequestId"');
    expect(call.values).toEqual([TENANT_A, [ORDER, ORDER.toUpperCase()]]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: "order_return",
      orderRef: ORDER,
      returnRequestId: RETURN_ID,
    });
  });

  it("findOrderLedger matches the EXACT strings given: it de-duplicates and drops blank refs, never lower-cases", async () => {
    const recorder = createRecordingPrisma({ $queryRaw: [] });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.findOrderLedger(
      TENANT_A,
      [ORDER, ORDER, "", "  ", "\t", ORDER.toUpperCase()],
      recorder.prisma,
    );
    const call = recorder.calls[0];
    expect(call?.kind === "raw" && call.values).toEqual([TENANT_A, [ORDER, ORDER.toUpperCase()]]);
  });

  it("findOrderLedger with no usable ref returns [] without a query", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    expect(await log.findOrderLedger(TENANT_A, [], recorder.prisma)).toEqual([]);
    expect(await log.findOrderLedger(TENANT_A, ["", " "], recorder.prisma)).toEqual([]);
    expect(recorder.calls).toEqual([]);
  });

  it("findOrderLedger requires the tx", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await expect(log.findOrderLedger(TENANT_A, [ORDER], undefined)).rejects.toThrow(/transaction/);
    await expect(log.findOrderLedger(TENANT_A, [ORDER], null)).rejects.toThrow(/transaction/);
    expect(recorder.calls).toEqual([]);
  });

  it("toEntry carries returnRequestId for order_return rows and omits the null key", async () => {
    const recorder = createRecordingPrisma({
      "inventoryAdjustment.findMany": [
        {
          ...row(1),
          kind: "order_return",
          orderRef: ORDER,
          fulfillmentOrderId: null,
          returnRequestId: RETURN_ID,
        },
        { ...row(2), orderRef: null, fulfillmentOrderId: null, returnRequestId: null },
      ],
    });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    const [returned, staff] = await log.list(
      { first: 10, includeOrderReturns: true },
      TENANT_A,
      recorder.prisma,
    );
    expect(returned).toMatchObject({ kind: "order_return", returnRequestId: RETURN_ID });
    expect(Object.keys(returned ?? {})).not.toContain("fulfillmentOrderId");
    expect(Object.keys(staff ?? {})).not.toContain("returnRequestId");
  });
});

describe("PrismaInventoryAdjustmentLog order_refund", () => {
  const REFUND_ID = fid(0x701);
  const orderRefund = (overrides: Partial<InventoryAdjustmentAppend> = {}) =>
    append(1, {
      kind: "order_refund",
      reason: "return_restock",
      delta: 2,
      onHandAfter: 9,
      actorId: "staff-1",
      note: null,
      orderRef: fid(0x4ab),
      refundRequestId: REFUND_ID,
      ...overrides,
    });

  it("claimOrderRefund inserts once per (refund, item) with every value bound", async () => {
    const recorder = createRecordingPrisma({ $queryRaw: [{ id: fid(0x301) }] });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    expect(await log.claimOrderRefund(orderRefund(), TENANT_A, recorder.prisma)).toBe(true);
    expect(recorder.calls).toHaveLength(1);
    const call = recorder.calls[0];
    if (call?.kind !== "raw") throw new Error("expected one raw statement");
    expect(call.sql).toContain(
      `ON CONFLICT ("tenant_id", "refund_request_id", "item_id") WHERE "kind" = 'order_refund'`,
    );
    expect(call.sql).toContain("DO NOTHING");
    for (const value of [fid(0x301), TENANT_A, fid(0x201), fid(0x4ab), REFUND_ID, "staff-1"]) {
      expect(call.sql).not.toContain(value);
      expect(call.values).toContain(value);
    }
  });

  it("claimOrderRefund answers false only for no row, and lets a database failure through", async () => {
    const taken = createRecordingPrisma({ $queryRaw: [] });
    const log = new PrismaInventoryAdjustmentLog({ prisma: taken.prisma });
    expect(await log.claimOrderRefund(orderRefund(), TENANT_A, taken.prisma)).toBe(false);
    const failing = createRecordingPrisma({
      $queryRaw: () => {
        throw new Error("violates check constraint");
      },
    });
    await expect(log.claimOrderRefund(orderRefund(), TENANT_A, failing.prisma)).rejects.toThrow(
      "violates check constraint",
    );
  });

  it("claimOrderRefund needs the transaction and its own kind, before any statement", async () => {
    const recorder = createRecordingPrisma();
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await expect(log.claimOrderRefund(orderRefund(), TENANT_A, undefined)).rejects.toThrow(
      /transaction/,
    );
    await expect(log.claimOrderRefund(append(1), TENANT_A, recorder.prisma)).rejects.toThrow(
      /order_refund/,
    );
    await expect(log.claimOrderRefund(orderRefund(), TENANT_B, recorder.prisma)).rejects.toThrow();
    expect(recorder.calls).toEqual([]);
  });

  it("record and list carry the refund id, and only on its rows", async () => {
    const recorder = createRecordingPrisma({
      "inventoryAdjustment.findMany": [
        { ...row(1), kind: "order_refund", orderRef: fid(0x4ab), refundRequestId: REFUND_ID },
        { ...row(2), refundRequestId: null },
      ],
    });
    const log = new PrismaInventoryAdjustmentLog({ prisma: recorder.prisma });
    await log.record([append(1), orderRefund({ id: fid(0x399) })], TENANT_A, recorder.prisma);
    const { data } = recorder.delegateCalls()[0]?.args as { data: Record<string, unknown>[] };
    expect(data.map((one) => one["refundRequestId"])).toEqual([undefined, REFUND_ID]);
    const [refund, staff] = await log.list(
      { first: 10, includeOrderRefunds: true },
      TENANT_A,
      recorder.prisma,
    );
    expect(refund).toMatchObject({ kind: "order_refund", refundRequestId: REFUND_ID });
    expect(Object.keys(staff ?? {})).not.toContain("refundRequestId");
  });
});
