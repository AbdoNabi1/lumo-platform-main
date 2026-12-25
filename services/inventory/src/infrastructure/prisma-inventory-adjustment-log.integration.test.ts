import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import type { InventoryAdjustmentAppend } from "../domain/stock-adjustment";
import { PrismaInventoryAdjustmentLog } from "./prisma-inventory-adjustment-log";

/**
 * Wave 3a-2 / T2-B — real PostgreSQL coverage for the append-only stock history (CI only: the job
 * `Migrations + Prisma repository integration` sets `DATABASE_URL_TEST`; skipped everywhere else).
 *
 * The CI connection role is a superuser, so RLS is inert on it. Every isolation assertion therefore runs inside
 * `runWithRlsEnforced`: a throwaway NOLOGIN NOBYPASSRLS role with DML on the history table only, so the
 * `tenant_isolation` policy (USING + WITH CHECK) is what decides — and the suite asserts that role is neither a
 * superuser nor BYPASSRLS INSIDE the enforced transaction, so a regression to a bypassing role fails loudly.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const TABLES = [{ schema: "inventory", table: "inventory_adjustments" }] as const;

describe.runIf(Boolean(databaseUrl))("PrismaInventoryAdjustmentLog (integration)", () => {
  // describe.runIf still collects its body when skipped, so nothing may connect (or throw) at collection time.
  let prisma: Database;
  let log: PrismaInventoryAdjustmentLog;
  const tenants: string[] = [];
  let tenantA = "";
  let tenantB = "";

  function append(
    tenantId: string,
    overrides: Partial<InventoryAdjustmentAppend> = {},
  ): InventoryAdjustmentAppend {
    return {
      id: crypto.randomUUID(),
      tenantId,
      itemId: crypto.randomUUID(),
      productRef: "product-itest",
      variantRef: "variant-itest",
      warehouseId: "wh-itest",
      kind: "adjust",
      reason: "correction",
      delta: 2,
      onHandAfter: 8,
      reservedAfter: 3,
      actorId: "staff-itest",
      note: "recount",
      ...overrides,
    };
  }

  beforeAll(() => {
    prisma = createTestPrismaClient(databaseUrl);
    log = new PrismaInventoryAdjustmentLog({ prisma });
  });

  beforeEach(() => {
    expect.hasAssertions();
    tenantA = `tenant-itest-adj-a-${crypto.randomUUID()}`;
    tenantB = `tenant-itest-adj-b-${crypto.randomUUID()}`;
    tenants.push(tenantA, tenantB);
  });

  afterAll(async () => {
    for (const tenantId of tenants) {
      await prisma.inventoryAdjustment.deleteMany({ where: { tenantId } });
    }
    await prisma.$disconnect();
  });

  it("the probe role has rolbypassrls = false and rolsuper = false", async () => {
    const rows = await runWithRlsEnforced(
      prisma,
      tenantA,
      TABLES,
      (tx) =>
        tx.$queryRaw<
          { rolbypassrls: boolean; rolsuper: boolean }[]
        >`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(rows).toEqual([{ rolbypassrls: false, rolsuper: false }]);
  });

  it("tenant A writes and reads its rows under an enforcing role", async () => {
    const entry = append(tenantA);
    const entries = await runWithRlsEnforced(prisma, tenantA, TABLES, async (tx) => {
      await log.record([entry], tenantA, tx);
      return log.list({ first: 10 }, tenantA, tx);
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ ...entry, createdAt: expect.any(Date) });
  });

  it("tenant A cannot read tenant B's rows (USING)", async () => {
    await runWithRlsEnforced(prisma, tenantB, TABLES, (tx) =>
      log.record([append(tenantB)], tenantB, tx),
    );
    const seenByA = await runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
      tx.inventoryAdjustment.findMany({ where: { tenantId: tenantB } }),
    );
    expect(seenByA).toEqual([]);
    const seenByB = await runWithRlsEnforced(prisma, tenantB, TABLES, (tx) =>
      tx.inventoryAdjustment.findMany({ where: { tenantId: tenantB } }),
    );
    expect(seenByB).toHaveLength(1);
  });

  it("an insert naming tenant B under tenant A's scope is refused (WITH CHECK)", async () => {
    await expect(
      runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
        // bypass the adapter's own tenant assertion on purpose: this proves the DATABASE refuses it
        tx.inventoryAdjustment.create({ data: { ...toData(append(tenantB)) } }),
      ),
    ).rejects.toThrow();
    const leaked = await prisma.inventoryAdjustment.findMany({ where: { tenantId: tenantB } });
    expect(leaked).toEqual([]);
  });

  it("no app.tenant_id → no rows visible and the insert is refused", async () => {
    await runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
      log.record([append(tenantA)], tenantA, tx),
    );
    const visible = await runWithRlsEnforced(prisma, tenantA, TABLES, async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', '', true)`;
      return tx.inventoryAdjustment.findMany({ where: { tenantId: tenantA } });
    });
    expect(visible).toEqual([]);
    await expect(
      runWithRlsEnforced(prisma, tenantA, TABLES, async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.tenant_id', '', true)`;
        await tx.inventoryAdjustment.create({ data: toData(append(tenantA)) });
      }),
    ).rejects.toThrow();
  });

  it("created_at is stamped by the database layer (not the caller) and is equal for the rows of one record call; the keyset still totally orders them", async () => {
    const before = Date.now();
    const entries = [append(tenantA), append(tenantA), append(tenantA)];
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantA}, true)`;
      await log.record(entries, tenantA, tx);
    });
    const rows = await log.list({ first: 10 }, tenantA);
    expect(rows).toHaveLength(3);
    const stamps = new Set(rows.map((row) => row.createdAt.getTime()));
    expect(stamps.size).toBe(1);
    const stamp = rows[0]?.createdAt.getTime() ?? 0;
    expect(stamp).toBeGreaterThanOrEqual(before - 60_000);
    expect(stamp).toBeLessThanOrEqual(Date.now() + 60_000);
    // total order: id desc within the equal timestamp
    expect(rows.map((row) => row.id)).toEqual(
      entries
        .map((entry) => entry.id)
        .sort()
        .reverse(),
    );
  });

  it("CHECK constraints reject a bad kind, a bad reason, delta 0, negative on_hand_after, reserved_after above on_hand_after and a 201-char note", async () => {
    const bad: Record<string, InventoryAdjustmentAppend> = {
      kind: append(tenantA, { kind: "bogus" as never }),
      reason: append(tenantA, { reason: "bogus" as never }),
      delta: append(tenantA, { delta: 0 }),
      onHand: append(tenantA, { onHandAfter: -1, reservedAfter: 0 }),
      reserved: append(tenantA, { onHandAfter: 2, reservedAfter: 3 }),
      note: append(tenantA, { note: "x".repeat(201) }),
    };
    for (const [name, entry] of Object.entries(bad)) {
      await expect(
        prisma.inventoryAdjustment.create({ data: toData(entry) }),
        `expected the ${name} CHECK to refuse the row`,
      ).rejects.toThrow();
    }
    expect(await prisma.inventoryAdjustment.count({ where: { tenantId: tenantA } })).toBe(0);
  });

  it("list: newest first, cursor pages disjoint, stable at equal created_at (real SQL)", async () => {
    const entries = Array.from({ length: 5 }, () => append(tenantA));
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantA}, true)`;
      await log.record(entries.slice(0, 3), tenantA, tx);
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantA}, true)`;
      await log.record(entries.slice(3), tenantA, tx);
    });

    const everything = await log.list({ first: 10 }, tenantA);
    expect(everything).toHaveLength(5);
    // the later two are newer, so they come first (id desc inside each equal-timestamp group)
    const laterIds = entries
      .slice(3)
      .map((entry) => entry.id)
      .sort()
      .reverse();
    expect(everything.slice(0, 2).map((row) => row.id)).toEqual(laterIds);

    const seen: string[] = [];
    let after: { createdAt: string; id: string } | undefined;
    for (let page = 0; page < 5; page += 1) {
      const rows = await log.list({ first: 2, ...(after ? { after } : {}) }, tenantA);
      const visible = rows.slice(0, 2);
      seen.push(...visible.map((row) => row.id));
      if (rows.length <= 2) break;
      const last = visible[visible.length - 1];
      if (last === undefined) break;
      after = { createdAt: last.createdAt.toISOString(), id: last.id };
    }
    expect(seen).toEqual(everything.map((row) => row.id));
    expect(new Set(seen).size).toBe(5);
  });

  it("legacyItemIds returns the variant's rows plus null rows of those items only", async () => {
    const legacyItem = crypto.randomUUID();
    const otherLegacy = crypto.randomUUID();
    const mine = append(tenantA);
    const legacy = append(tenantA, { variantRef: null, itemId: legacyItem });
    const foreignLegacy = append(tenantA, { variantRef: null, itemId: otherLegacy });
    const otherVariant = append(tenantA, { variantRef: "variant-other" });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantA}, true)`;
      await log.record([mine, legacy, foreignLegacy, otherVariant], tenantA, tx);
    });
    const rows = await log.list(
      {
        first: 10,
        productId: "product-itest",
        variantId: "variant-itest",
        legacyItemIds: [legacyItem],
      },
      tenantA,
    );
    expect(rows.map((row) => row.id).sort()).toEqual([mine.id, legacy.id].sort());
  });

  // ---- wave 3b-1b T1-C (c2 §7): order_shipment rows in the history read model --------------------------------
  function shipment(tenantId: string, overrides: Partial<InventoryAdjustmentAppend> = {}) {
    return append(tenantId, {
      kind: "order_shipment",
      reason: "correction",
      delta: -2,
      onHandAfter: 6,
      reservedAfter: 1,
      actorId: null,
      note: null,
      orderRef: crypto.randomUUID(),
      fulfillmentOrderId: crypto.randomUUID(),
      ...overrides,
    });
  }

  async function recordTx(tenantId: string, entries: readonly InventoryAdjustmentAppend[]) {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      await log.record(entries, tenantId, tx);
    });
  }

  it("history default read excludes order_shipment; includeOrderShipments=false is the same; the opt-in returns it with its order fields and no actor (real SQL)", async () => {
    const staff = append(tenantA);
    const system = shipment(tenantA);
    await recordTx(tenantA, [staff, system]);

    const byDefault = await log.list({ first: 10 }, tenantA);
    expect(byDefault.map((row) => row.id)).toEqual([staff.id]);
    const off = await log.list({ first: 10, includeOrderShipments: false }, tenantA);
    expect(off.map((row) => row.id)).toEqual([staff.id]);

    const on = await log.list({ first: 10, includeOrderShipments: true }, tenantA);
    expect(on.map((row) => row.id).sort()).toEqual([staff.id, system.id].sort());
    const returned = on.find((row) => row.id === system.id);
    expect(returned).toMatchObject({
      kind: "order_shipment",
      reason: "correction",
      actorId: null,
      orderRef: system.orderRef,
      fulfillmentOrderId: system.fulfillmentOrderId,
    });
    const plain = on.find((row) => row.id === staff.id);
    expect(Object.keys(plain ?? {})).not.toContain("orderRef");
  });

  it("history pagination is unaffected by the excluded kind: the newest rows are shipments, pages of 2 still walk every staff row exactly once with no short page (real SQL)", async () => {
    const staff = Array.from({ length: 5 }, () => append(tenantA));
    await recordTx(tenantA, staff);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await recordTx(
      tenantA,
      Array.from({ length: 4 }, () => shipment(tenantA, { itemId: crypto.randomUUID() })),
    );

    const seen: string[] = [];
    const sizes: number[] = [];
    let after: { createdAt: string; id: string } | undefined;
    for (let page = 0; page < 6; page += 1) {
      const rows = await log.list({ first: 2, ...(after ? { after } : {}) }, tenantA);
      const visible = rows.slice(0, 2);
      sizes.push(visible.length);
      seen.push(...visible.map((row) => row.id));
      if (rows.length <= 2) break;
      const last = visible[visible.length - 1];
      if (last === undefined) break;
      after = { createdAt: last.createdAt.toISOString(), id: last.id };
    }
    expect(sizes).toEqual([2, 2, 1]);
    expect([...seen].sort()).toEqual(staff.map((row) => row.id).sort());
    expect(new Set(seen).size).toBe(5);

    // with the opt-in the same walk sees all nine rows once, shipments first (they are newer)
    const all: string[] = [];
    let cursor: { createdAt: string; id: string } | undefined;
    for (let page = 0; page < 6; page += 1) {
      const rows = await log.list(
        { first: 4, includeOrderShipments: true, ...(cursor ? { after: cursor } : {}) },
        tenantA,
      );
      const visible = rows.slice(0, 4);
      all.push(...visible.map((row) => row.id));
      if (rows.length <= 4) break;
      const last = visible[visible.length - 1];
      if (last === undefined) break;
      cursor = { createdAt: last.createdAt.toISOString(), id: last.id };
    }
    expect(all).toHaveLength(9);
    expect(new Set(all).size).toBe(9);
    expect(
      (await log.list({ first: 9, includeOrderShipments: true }, tenantA))
        .slice(0, 4)
        .every((row) => row.kind === "order_shipment"),
    ).toBe(true);
  });

  it("history exclusion composes with the product, warehouse and legacy-item filters and stays tenant-scoped (real SQL)", async () => {
    const legacyItem = crypto.randomUUID();
    const mine = append(tenantA);
    const legacy = append(tenantA, { variantRef: null, itemId: legacyItem });
    const system = shipment(tenantA, { itemId: legacyItem, variantRef: "variant-itest" });
    const foreign = shipment(tenantB);
    await recordTx(tenantA, [mine, legacy, system]);
    await recordTx(tenantB, [foreign]);
    const filtered = {
      first: 10,
      productId: "product-itest",
      variantId: "variant-itest",
      legacyItemIds: [legacyItem],
    };
    expect((await log.list(filtered, tenantA)).map((row) => row.id).sort()).toEqual(
      [mine.id, legacy.id].sort(),
    );
    expect(
      (await log.list({ ...filtered, includeOrderShipments: true }, tenantA))
        .map((row) => row.id)
        .sort(),
    ).toEqual([mine.id, legacy.id, system.id].sort());
    expect(await log.list({ first: 10, includeOrderShipments: true }, "tenant-nobody")).toEqual([]);
  });

  // ---- wave 3b-1b-3 T1b: order_return rows, the claim index, the order ledger read ---------------------------
  function restock(tenantId: string, overrides: Partial<InventoryAdjustmentAppend> = {}) {
    return append(tenantId, {
      kind: "order_return",
      reason: "return_restock",
      delta: 2,
      onHandAfter: 9,
      reservedAfter: 1,
      actorId: "staff-itest",
      note: null,
      orderRef: crypto.randomUUID(),
      returnRequestId: crypto.randomUUID(),
      ...overrides,
    });
  }

  async function claimTx(tenantId: string, entry: InventoryAdjustmentAppend): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return log.claimOrderReturn(entry, tenantId, tx);
    });
  }

  async function ledgerTx(tenantId: string, refs: readonly string[]) {
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return log.findOrderLedger(tenantId, refs, tx);
    });
  }

  it("a valid order_return row is accepted by every CHECK and reads back with its return id and actor (real SQL)", async () => {
    const entry = restock(tenantA);
    expect(await claimTx(tenantA, entry)).toBe(true);
    const rows = await log.list({ first: 10, includeOrderReturns: true }, tenantA);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: entry.id,
      kind: "order_return",
      reason: "return_restock",
      delta: 2,
      actorId: "staff-itest",
      orderRef: entry.orderRef,
      returnRequestId: entry.returnRequestId,
    });
    expect(Object.keys(rows[0] ?? {})).not.toContain("fulfillmentOrderId");
  });

  it("the order_return CHECK refuses every B2 violation, including tab/newline-only order_ref and actor_id (real SQL)", async () => {
    const bad: Record<string, InventoryAdjustmentAppend> = {
      "null order_ref": restock(tenantA, { orderRef: null }),
      "empty order_ref": restock(tenantA, { orderRef: "" }),
      "space-only order_ref": restock(tenantA, { orderRef: "   " }),
      "tab-only order_ref": restock(tenantA, { orderRef: "\t" }),
      "newline-only order_ref": restock(tenantA, { orderRef: "\n" }),
      "mixed whitespace order_ref": restock(tenantA, { orderRef: " \t\r\n " }),
      "null return id": restock(tenantA, { returnRequestId: null }),
      "fulfilment id present": restock(tenantA, { fulfillmentOrderId: crypto.randomUUID() }),
      "delta 0": restock(tenantA, { delta: 0 }),
      "negative delta": restock(tenantA, { delta: -2 }),
      "reason correction": restock(tenantA, { reason: "correction" }),
      "reason received": restock(tenantA, { reason: "received" }),
      "null actor": restock(tenantA, { actorId: null }),
      "empty actor": restock(tenantA, { actorId: "" }),
      "space-only actor": restock(tenantA, { actorId: "  " }),
      "tab-only actor": restock(tenantA, { actorId: "\t" }),
      "newline-only actor": restock(tenantA, { actorId: "\n" }),
    };
    for (const [name, entry] of Object.entries(bad)) {
      await expect(
        prisma.inventoryAdjustment.create({ data: toData(entry) }),
        `expected the order_return CHECK to refuse: ${name}`,
      ).rejects.toThrow();
    }
    // a padded but non-blank value is content, not blank
    await prisma.inventoryAdjustment.create({
      data: toData(restock(tenantA, { orderRef: " x ", actorId: "\tstaff\n" })),
    });
    expect(await prisma.inventoryAdjustment.count({ where: { tenantId: tenantA } })).toBe(1);
  });

  it("a return id on any non-order_return kind is refused, while old-style rows without it are unchanged (real SQL)", async () => {
    for (const kind of ["receive", "adjust", "transfer_out", "transfer_in"] as const) {
      await expect(
        prisma.inventoryAdjustment.create({
          data: toData(append(tenantA, { kind, returnRequestId: crypto.randomUUID() })),
        }),
        `${kind} must not carry a return id`,
      ).rejects.toThrow();
    }
    await expect(
      prisma.inventoryAdjustment.create({
        data: toData(shipment(tenantA, { returnRequestId: crypto.randomUUID() })),
      }),
    ).rejects.toThrow();
    // old-style writes: staff rows and shipment rows with no return id insert exactly as before
    await recordTx(tenantA, [append(tenantA), shipment(tenantA)]);
    // the shipment CHECK is untouched: a shipment without a fulfilment is still refused
    await expect(
      prisma.inventoryAdjustment.create({
        data: toData(shipment(tenantA, { fulfillmentOrderId: null })),
      }),
    ).rejects.toThrow();
    // the kind CHECK still refuses an unknown kind
    await expect(
      prisma.inventoryAdjustment.create({
        data: toData(append(tenantA, { kind: "bogus" as never })),
      }),
    ).rejects.toThrow();
    expect(await prisma.inventoryAdjustment.count({ where: { tenantId: tenantA } })).toBe(2);
  });

  it("the claim index: the same (return, item) claims once; another item, another return and another tenant each claim again (real SQL)", async () => {
    const returnId = crypto.randomUUID();
    const itemId = crypto.randomUUID();
    expect(await claimTx(tenantA, restock(tenantA, { returnRequestId: returnId, itemId }))).toBe(
      true,
    );
    expect(await claimTx(tenantA, restock(tenantA, { returnRequestId: returnId, itemId }))).toBe(
      false,
    );
    expect(
      await claimTx(
        tenantA,
        restock(tenantA, { returnRequestId: returnId, itemId: crypto.randomUUID() }),
      ),
    ).toBe(true);
    expect(
      await claimTx(tenantA, restock(tenantA, { returnRequestId: crypto.randomUUID(), itemId })),
    ).toBe(true);
    expect(await claimTx(tenantB, restock(tenantB, { returnRequestId: returnId, itemId }))).toBe(
      true,
    );
    expect(await prisma.inventoryAdjustment.count({ where: { tenantId: tenantA } })).toBe(3);
  });

  it("only the (return, item) collision returns false: a reused row id (PK) and a CHECK violation throw (real SQL)", async () => {
    const first = restock(tenantA);
    expect(await claimTx(tenantA, first)).toBe(true);
    // same primary key, different (return, item) key -> a PK violation, never 'already claimed'
    await expect(claimTx(tenantA, restock(tenantA, { id: first.id }))).rejects.toThrow();
    // a row that breaks the CHECK on the database side (bypassing the domain assertion) throws too
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantA}, true)`;
        return tx.$queryRaw`
          INSERT INTO "inventory"."inventory_adjustments"
            ("id", "tenant_id", "item_id", "product_ref", "warehouse_id", "kind", "reason", "delta",
             "on_hand_after", "reserved_after", "actor_id", "order_ref", "return_request_id")
          VALUES (${crypto.randomUUID()}::uuid, ${tenantA}, ${crypto.randomUUID()}::uuid, 'p', 'w',
                  'order_return', 'return_restock', 1, 1, 0, E'\\t', ${crypto.randomUUID()}, ${crypto.randomUUID()}::uuid)
          ON CONFLICT ("tenant_id", "return_request_id", "item_id") WHERE "kind" = 'order_return'
          DO NOTHING
          RETURNING "id"`;
      }),
    ).rejects.toThrow();
  });

  it("two concurrent claims of the same (return, item) in separate transactions: exactly one wins (real SQL)", async () => {
    const returnId = crypto.randomUUID();
    const itemId = crypto.randomUUID();
    const results = await Promise.all([
      claimTx(tenantA, restock(tenantA, { returnRequestId: returnId, itemId })),
      claimTx(tenantA, restock(tenantA, { returnRequestId: returnId, itemId })),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await prisma.inventoryAdjustment.count({ where: { tenantId: tenantA } })).toBe(1);
  });

  it("findOrderLedger returns both system kinds of the order oldest first, exact strings only, never staff rows, other orders or other tenants (real SQL)", async () => {
    const order = crypto.randomUUID();
    const upper = order.toUpperCase();
    const hasLetter = order !== upper;
    const first = shipment(tenantA, { orderRef: order, itemId: crypto.randomUUID() });
    await recordTx(tenantA, [first]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = restock(tenantA, { orderRef: order });
    expect(await claimTx(tenantA, second)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const alias = shipment(tenantA, { orderRef: upper, itemId: crypto.randomUUID() });
    await recordTx(tenantA, [
      alias,
      append(tenantA),
      shipment(tenantA),
      restock(tenantA, { orderRef: crypto.randomUUID() }),
    ]);
    await recordTx(tenantB, [shipment(tenantB, { orderRef: order })]);

    const exact = await ledgerTx(tenantA, [order]);
    expect(exact.map((row) => row.id)).toEqual([first.id, second.id]);
    expect(exact.map((row) => row.kind)).toEqual(["order_shipment", "order_return"]);
    expect(exact[1]).toMatchObject({
      returnRequestId: second.returnRequestId,
      actorId: "staff-itest",
    });
    if (hasLetter) {
      expect((await ledgerTx(tenantA, [upper])).map((row) => row.id)).toEqual([alias.id]);
      expect((await ledgerTx(tenantA, [order, upper])).map((row) => row.id)).toEqual([
        first.id,
        second.id,
        alias.id,
      ]);
    }
    expect(await ledgerTx(tenantA, [])).toEqual([]);
    expect(await ledgerTx(tenantA, ["", "  "])).toEqual([]);
    expect(await ledgerTx(tenantA, [crypto.randomUUID()])).toEqual([]);
    expect((await ledgerTx(tenantB, [order])).map((row) => row.tenantId)).toEqual([tenantB]);
  });

  it("findOrderLedger and claimOrderReturn under an enforcing role: tenant A sees only its rows and a cross-tenant insert is refused (RLS, real SQL)", async () => {
    const order = crypto.randomUUID();
    const mine = restock(tenantA, { orderRef: order });
    await runWithRlsEnforced(prisma, tenantA, TABLES, async (tx) => {
      expect(await log.claimOrderReturn(mine, tenantA, tx)).toBe(true);
    });
    await runWithRlsEnforced(prisma, tenantB, TABLES, async (tx) => {
      expect(await log.claimOrderReturn(restock(tenantB, { orderRef: order }), tenantB, tx)).toBe(
        true,
      );
    });
    const seenByA = await runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
      log.findOrderLedger(tenantA, [order], tx),
    );
    expect(seenByA.map((row) => row.id)).toEqual([mine.id]);
    // tenant A asking for tenant B's tenant id still sees nothing (the policy, not the predicate, decides)
    expect(
      await runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
        log.findOrderLedger(tenantB, [order], tx),
      ),
    ).toEqual([]);
    // the insert naming tenant B under tenant A's scope is refused by WITH CHECK
    await expect(
      runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
        log.claimOrderReturn(restock(tenantB, { orderRef: order }), tenantB, tx),
      ),
    ).rejects.toThrow();
  });

  it("includeOrderReturns: all four flag combinations return exactly their kinds (real SQL)", async () => {
    const staff = append(tenantA);
    const ship = shipment(tenantA);
    const ret = restock(tenantA);
    await recordTx(tenantA, [staff, ship]);
    expect(await claimTx(tenantA, ret)).toBe(true);
    const ids = async (flags: { includeOrderShipments?: boolean; includeOrderReturns?: boolean }) =>
      (await log.list({ first: 10, ...flags }, tenantA)).map((row) => row.id).sort();
    expect(await ids({})).toEqual([staff.id]);
    expect(await ids({ includeOrderShipments: true })).toEqual([staff.id, ship.id].sort());
    expect(await ids({ includeOrderReturns: true })).toEqual([staff.id, ret.id].sort());
    expect(await ids({ includeOrderShipments: true, includeOrderReturns: true })).toEqual(
      [staff.id, ship.id, ret.id].sort(),
    );
    expect(await ids({ includeOrderShipments: false, includeOrderReturns: false })).toEqual([
      staff.id,
    ]);
  });

  it("pages of 2 over mixed cursors: the return exclusion is applied before the page is cut for every flag combination (real SQL)", async () => {
    const staff = Array.from({ length: 3 }, () => append(tenantA));
    await recordTx(tenantA, staff);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await recordTx(tenantA, [shipment(tenantA), shipment(tenantA)]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (let n = 0; n < 3; n += 1) {
      expect(await claimTx(tenantA, restock(tenantA))).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const walk = async (flags: {
      includeOrderShipments?: boolean;
      includeOrderReturns?: boolean;
    }) => {
      const seen: string[] = [];
      const sizes: number[] = [];
      let after: { createdAt: string; id: string } | undefined;
      for (let page = 0; page < 10; page += 1) {
        const rows = await log.list({ first: 2, ...flags, ...(after ? { after } : {}) }, tenantA);
        const visible = rows.slice(0, 2);
        sizes.push(visible.length);
        seen.push(...visible.map((row) => row.id));
        if (rows.length <= 2) break;
        const last = visible[visible.length - 1];
        if (last === undefined) break;
        after = { createdAt: last.createdAt.toISOString(), id: last.id };
      }
      return { seen, sizes };
    };
    const none = await walk({});
    expect(none.sizes).toEqual([2, 1]);
    expect([...none.seen].sort()).toEqual(staff.map((row) => row.id).sort());
    const shipments = await walk({ includeOrderShipments: true });
    expect(shipments.seen).toHaveLength(5);
    expect(new Set(shipments.seen).size).toBe(5);
    const returns = await walk({ includeOrderReturns: true });
    expect(returns.seen).toHaveLength(6);
    expect(new Set(returns.seen).size).toBe(6);
    expect(returns.sizes).toEqual([2, 2, 2]);
    const everything = await walk({ includeOrderShipments: true, includeOrderReturns: true });
    expect(everything.seen).toHaveLength(8);
    expect(new Set(everything.seen).size).toBe(8);
  });

  // ---- wave 3b-2b-2 T1: order_refund rows ----------------------------------------------------------------------
  const refunded = (tenantId: string, overrides: Partial<InventoryAdjustmentAppend> = {}) =>
    restock(tenantId, {
      kind: "order_refund",
      returnRequestId: null,
      refundRequestId: crypto.randomUUID(),
      ...overrides,
    });
  const claimRefundTx = (tenantId: string, entry: InventoryAdjustmentAppend): Promise<boolean> =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
      return log.claimOrderRefund(entry, tenantId, tx);
    });

  it("order_refund: claimed once per (refund, item) also when two transactions race, read back in the ledger and in its own history opt-in (real SQL)", async () => {
    const entry = refunded(tenantA);
    const again = { ...entry, id: crypto.randomUUID() };
    const claims = await Promise.all([
      claimRefundTx(tenantA, entry),
      claimRefundTx(tenantA, again),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(
      await claimRefundTx(tenantA, {
        ...refunded(tenantA),
        orderRef: entry.orderRef,
        refundRequestId: entry.refundRequestId,
      }),
    ).toBe(true);
    const ledger = await ledgerTx(tenantA, [entry.orderRef ?? ""]);
    expect(ledger.map((row) => [row.kind, row.refundRequestId])).toEqual([
      ["order_refund", entry.refundRequestId],
      ["order_refund", entry.refundRequestId],
    ]);
    const others = { includeOrderShipments: true, includeOrderReturns: true };
    expect(await log.list({ first: 10, ...others }, tenantA)).toEqual([]);
    expect(await log.list({ first: 10, includeOrderRefunds: true }, tenantA)).toHaveLength(2);
  });

  it("the order_refund CHECK refuses every bad shape, and a refund id on any other kind (real SQL)", async () => {
    const bad: Record<string, InventoryAdjustmentAppend> = {
      "no order": refunded(tenantA, { orderRef: null }),
      "blank order": refunded(tenantA, { orderRef: "\t" }),
      "no refund id": refunded(tenantA, { refundRequestId: null }),
      "a return id too": refunded(tenantA, { returnRequestId: crypto.randomUUID() }),
      "a fulfilment id": refunded(tenantA, { fulfillmentOrderId: crypto.randomUUID() }),
      "negative delta": refunded(tenantA, { delta: -1 }),
      "another reason": refunded(tenantA, { reason: "correction" }),
      "no actor": refunded(tenantA, { actorId: null }),
      "blank actor": refunded(tenantA, { actorId: "\n" }),
      "refund id on a staff row": append(tenantA, { refundRequestId: crypto.randomUUID() }),
      "refund id on a shipment": shipment(tenantA, { refundRequestId: crypto.randomUUID() }),
      "refund id on a return": restock(tenantA, { refundRequestId: crypto.randomUUID() }),
    };
    for (const [name, entry] of Object.entries(bad)) {
      await expect(
        prisma.inventoryAdjustment.create({ data: toData(entry) }),
        name,
      ).rejects.toThrow(/inventory_adjustments_/);
    }
    expect(await prisma.inventoryAdjustment.count({ where: { tenantId: tenantA } })).toBe(0);
  });

  it("an order_refund row stays inside its tenant (RLS, real SQL)", async () => {
    const mine = refunded(tenantA);
    await runWithRlsEnforced(prisma, tenantA, TABLES, async (tx) => {
      expect(await log.claimOrderRefund(mine, tenantA, tx)).toBe(true);
    });
    await expect(
      runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
        log.claimOrderRefund(refunded(tenantB), tenantB, tx),
      ),
    ).rejects.toThrow(/row-level security/);
    expect(
      await runWithRlsEnforced(prisma, tenantB, TABLES, (tx) =>
        log.findOrderLedger(tenantA, [mine.orderRef ?? ""], tx),
      ),
    ).toEqual([]);
  });

  it("one order's ledger is read through its index in a shop with 20,000 rows (EXPLAIN, real SQL)", async () => {
    const order = crypto.randomUUID();
    // On a temporary twin with the migrated indexes: 20,000 dead rows in the real table would change the plans that
    // later suites on this database pin.
    const plan = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        CREATE TEMP TABLE "ledger_twin" (LIKE "inventory"."inventory_adjustments" INCLUDING ALL) ON COMMIT DROP`;
      await tx.$executeRaw`
        INSERT INTO "ledger_twin"
          ("id", "tenant_id", "item_id", "product_ref", "warehouse_id", "kind", "reason", "delta",
           "on_hand_after", "reserved_after", "order_ref", "fulfillment_order_id")
        SELECT gen_random_uuid(), ${tenantA}, gen_random_uuid(), 'p', 'w', 'order_shipment', 'correction', -1,
               5, 0, gen_random_uuid()::text, gen_random_uuid()
          FROM generate_series(1, 20000)`;
      await tx.$executeRaw`ANALYZE "ledger_twin"`;
      // The literal kind list of findOrderLedger: the partial index serves it only while its predicate covers all three.
      return tx.$queryRaw<{ "QUERY PLAN": unknown }[]>`
        EXPLAIN (FORMAT JSON)
        SELECT "id" FROM "ledger_twin"
         WHERE "tenant_id" = ${tenantA} AND "order_ref" = ANY(${[order]}::text[])
           AND "kind" IN ('order_shipment', 'order_return', 'order_refund')`;
    });
    const text = JSON.stringify(plan);
    expect(text).toMatch(/"Index Cond":"[^}]*order_ref/);
    expect(text).not.toContain("Seq Scan");
  });
});

function toData(entry: InventoryAdjustmentAppend) {
  return {
    id: entry.id,
    tenantId: entry.tenantId,
    itemId: entry.itemId,
    productRef: entry.productRef,
    variantRef: entry.variantRef,
    warehouseId: entry.warehouseId,
    kind: entry.kind,
    reason: entry.reason,
    delta: entry.delta,
    onHandAfter: entry.onHandAfter,
    reservedAfter: entry.reservedAfter,
    actorId: entry.actorId,
    note: entry.note,
    ...(entry.orderRef != null ? { orderRef: entry.orderRef } : {}),
    ...(entry.fulfillmentOrderId != null ? { fulfillmentOrderId: entry.fulfillmentOrderId } : {}),
    ...(entry.returnRequestId != null ? { returnRequestId: entry.returnRequestId } : {}),
    ...(entry.refundRequestId != null ? { refundRequestId: entry.refundRequestId } : {}),
  };
}
