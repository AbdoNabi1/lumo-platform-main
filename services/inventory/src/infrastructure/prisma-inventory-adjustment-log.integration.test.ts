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
  };
}
