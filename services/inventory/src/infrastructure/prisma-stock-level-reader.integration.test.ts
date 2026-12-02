import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import { PrismaInventoryItemRepository } from "./prisma-inventory-item-repository";

/**
 * Wave 3a-2 / T3-B — real PostgreSQL coverage for the batched stock-row read (CI only: the job
 * `Migrations + Prisma repository integration` sets `DATABASE_URL_TEST`; skipped everywhere else).
 *
 * The CI connection role is a superuser, so RLS is inert on it. The isolation test therefore runs inside
 * `runWithRlsEnforced` (a throwaway NOLOGIN NOBYPASSRLS role) and asserts, inside that transaction, that the role is
 * neither a superuser nor BYPASSRLS.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const TABLES = [{ schema: "inventory", table: "inventory_items" }] as const;

describe.runIf(Boolean(databaseUrl))(
  "PrismaInventoryItemRepository.findLevels (integration)",
  () => {
    // describe.runIf still collects its body when skipped, so nothing may connect (or throw) at collection time.
    let prisma: Database;
    let repo: PrismaInventoryItemRepository;
    const tenants: string[] = [];
    let tenantA = "";
    let tenantB = "";

    beforeAll(() => {
      prisma = createTestPrismaClient(databaseUrl);
      repo = new PrismaInventoryItemRepository({
        prisma,
        outbox: undefined as never,
        context: undefined as never,
      });
    });

    beforeEach(() => {
      expect.hasAssertions();
      tenantA = `tenant-itest-lv-a-${crypto.randomUUID()}`;
      tenantB = `tenant-itest-lv-b-${crypto.randomUUID()}`;
      tenants.push(tenantA, tenantB);
    });

    afterAll(async () => {
      for (const tenantId of tenants) {
        await prisma.inventoryItem.deleteMany({ where: { tenantId } });
      }
      await prisma.$disconnect();
    });

    async function seed(
      tenantId: string,
      row: {
        readonly productRef: string;
        readonly variantRef: string | null;
        readonly warehouseId: string;
        readonly onHand: number;
        readonly reserved: number;
      },
    ): Promise<string> {
      const id = crypto.randomUUID();
      await prisma.inventoryItem.create({ data: { id, tenantId, version: 0, ...row } });
      return id;
    }

    it("findLevels returns exact and legacy rows for the product ids and honours warehouseId", async () => {
      const exact = await seed(tenantA, {
        productRef: "product-itest-1",
        variantRef: "variant-itest-1",
        warehouseId: "wh-itest-1",
        onHand: 10,
        reserved: 3,
      });
      const legacy = await seed(tenantA, {
        productRef: "product-itest-2",
        variantRef: null,
        warehouseId: "wh-itest-1",
        onHand: 7,
        reserved: 0,
      });
      const otherWarehouse = await seed(tenantA, {
        productRef: "product-itest-1",
        variantRef: "variant-itest-1",
        warehouseId: "wh-itest-2",
        onHand: 1,
        reserved: 0,
      });
      await seed(tenantA, {
        productRef: "product-itest-3",
        variantRef: null,
        warehouseId: "wh-itest-1",
        onHand: 99,
        reserved: 0,
      });

      const all = await repo.findLevels(
        { productIds: ["product-itest-1", "product-itest-2"] },
        tenantA,
      );
      expect([...all.map((row) => row.itemId)].sort()).toEqual(
        [exact, legacy, otherWarehouse].sort(),
      );
      const exactRecord = all.find((row) => row.itemId === exact);
      expect(exactRecord).toEqual({
        itemId: exact,
        productId: "product-itest-1",
        variantId: "variant-itest-1",
        warehouseId: "wh-itest-1",
        onHand: 10,
        reserved: 3,
      });

      const narrowed = await repo.findLevels(
        { productIds: ["product-itest-1", "product-itest-2"], warehouseId: "wh-itest-2" },
        tenantA,
      );
      expect(narrowed.map((row) => row.itemId)).toEqual([otherWarehouse]);
    });

    it("NULL variant_ref rows come back as variantId null", async () => {
      const legacy = await seed(tenantA, {
        productRef: "product-itest-9",
        variantRef: null,
        warehouseId: "wh-itest-1",
        onHand: 4,
        reserved: 1,
      });
      const rows = await repo.findLevels({ productIds: ["product-itest-9"] }, tenantA);
      expect(rows).toEqual([
        {
          itemId: legacy,
          productId: "product-itest-9",
          variantId: null,
          warehouseId: "wh-itest-1",
          onHand: 4,
          reserved: 1,
        },
      ]);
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

    it("enforcing role: tenant A never reads tenant B's rows", async () => {
      const own = await seed(tenantA, {
        productRef: "product-itest-5",
        variantRef: "variant-itest-5",
        warehouseId: "wh-itest-1",
        onHand: 2,
        reserved: 0,
      });
      await seed(tenantB, {
        productRef: "product-itest-5",
        variantRef: "variant-itest-5",
        warehouseId: "wh-itest-1",
        onHand: 50,
        reserved: 0,
      });
      const seenByA = await runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
        repo.findLevels({ productIds: ["product-itest-5"] }, tenantA, tx),
      );
      expect(seenByA.map((row) => row.itemId)).toEqual([own]);
      const rawB = await runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
        tx.inventoryItem.findMany({ where: { tenantId: tenantB } }),
      );
      expect(rawB).toEqual([]);
    });
  },
);
