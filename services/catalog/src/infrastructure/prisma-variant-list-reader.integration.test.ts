import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import { PrismaProductRepository } from "./prisma-catalog-repositories";

/**
 * Wave 3a-2 / T3-A — real PostgreSQL coverage for the Inventory page's variant read (CI only: the job
 * `Migrations + Prisma repository integration` sets `DATABASE_URL_TEST`; skipped everywhere else).
 *
 * The CI connection role is a superuser, so RLS is inert on it. The isolation test therefore runs inside
 * `runWithRlsEnforced` (a throwaway NOLOGIN NOBYPASSRLS role) and asserts, inside that transaction, that the role is
 * neither a superuser nor BYPASSRLS, so a regression to a bypassing role fails loudly instead of passing vacuously.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const TABLES = [
  { schema: "catalog", table: "products" },
  { schema: "catalog", table: "product_variants" },
] as const;

/**
 * UUIDs that sort in creation order: 00000000-0000-4000-8001-<hex n>.
 * The prefix must stay different from the product-list file's: both run in parallel on one database.
 */
const uid = (n: number): string => `00000000-0000-4000-8001-${n.toString(16).padStart(12, "0")}`;

describe.runIf(Boolean(databaseUrl))("PrismaProductRepository.listVariants (integration)", () => {
  // describe.runIf still collects its body when skipped, so nothing may connect (or throw) at collection time.
  let prisma: Database;
  let repo: PrismaProductRepository;
  const tenants: string[] = [];
  let tenantA = "";
  let tenantB = "";
  /** Per-run id base so reruns against the same database never collide on the primary keys. */
  let base = 0;

  beforeAll(() => {
    prisma = createTestPrismaClient(databaseUrl);
    repo = new PrismaProductRepository({
      prisma,
      outbox: undefined as never,
      context: undefined as never,
    });
    base = (Date.now() % 0x7fffffff) * 0x1000;
  });

  beforeEach(() => {
    expect.hasAssertions();
    tenantA = `tenant-itest-vl-a-${crypto.randomUUID()}`;
    tenantB = `tenant-itest-vl-b-${crypto.randomUUID()}`;
    tenants.push(tenantA, tenantB);
  });

  afterAll(async () => {
    for (const tenantId of tenants) {
      await prisma.productVariant.deleteMany({ where: { tenantId } });
      await prisma.product.deleteMany({ where: { tenantId } });
    }
    await prisma.$disconnect();
  });

  let sequence = 0;
  async function seedProduct(
    tenantId: string,
    name: string,
    variants: readonly {
      readonly sku: string;
      readonly barcode?: string;
      readonly tracksInventory?: boolean;
    }[],
    options: { readonly deleted?: boolean } = {},
  ): Promise<{ productId: string; variantIds: string[] }> {
    sequence += 1;
    const productId = uid(base + sequence * 0x100);
    await prisma.product.create({
      data: {
        id: productId,
        tenantId,
        sku: `P-${productId}`,
        name,
        slug: `slug-${productId}`,
        publishState: "published",
        categoryRefs: [],
        mediaRefs: ["asset-itest"],
        deletedAt: options.deleted === true ? new Date() : null,
      },
    });
    const variantIds: string[] = [];
    for (const [index, variant] of variants.entries()) {
      const id = uid(base + sequence * 0x100 + index + 1);
      variantIds.push(id);
      await prisma.productVariant.create({
        data: {
          id,
          tenantId,
          productId,
          sku: `${variant.sku}-${tenantId}`,
          priceAmountMinor: 100,
          currency: "USD",
          barcode: variant.barcode ?? null,
          tracksInventory: variant.tracksInventory ?? true,
        },
      });
    }
    return { productId, variantIds };
  }

  it("contains-search on product name, variant sku and barcode is case-insensitive in real SQL", async () => {
    const mug = await seedProduct(tenantA, "Blue Mug", [{ sku: "MUG" }]);
    const plate = await seedProduct(tenantA, "Plate", [
      { sku: "PLATE-BLUE" },
      { sku: "PLATE-2", barcode: "Barcode-BLUE-9" },
      { sku: "PLATE-3" },
    ]);
    const page = await repo.listVariants({ first: 50, query: "blue" }, tenantA);
    expect(page.items.map((row) => row.variantId)).toEqual([
      mug.variantIds[0],
      plate.variantIds[0],
      plate.variantIds[1],
    ]);
    // the full sibling set is returned even though only 2 of 3 plate variants matched
    expect(page.items[1]?.productVariants.map((v) => v.id)).toEqual(plate.variantIds);
  });

  it("id-asc keyset pages are disjoint across 120 variants", async () => {
    for (let p = 0; p < 40; p += 1) {
      await seedProduct(tenantA, `Product ${p}`, [
        { sku: `A-${p}` },
        { sku: `B-${p}` },
        { sku: `C-${p}` },
      ]);
    }
    const pages: string[][] = [];
    let after: string | undefined;
    for (let i = 0; i < 5; i += 1) {
      const page = await repo.listVariants(
        { first: 50, ...(after === undefined ? {} : { after }) },
        tenantA,
      );
      pages.push(page.items.map((row) => row.variantId));
      if (!page.pageInfo.hasNextPage) break;
      after = page.pageInfo.endCursor ?? undefined;
    }
    expect(pages.map((ids) => ids.length)).toEqual([50, 50, 20]);
    const all = pages.flat();
    expect(new Set(all).size).toBe(120);
    expect(all).toEqual([...all].sort());
  });

  it("tracked filter", async () => {
    const shirt = await seedProduct(tenantA, "Shirt", [
      { sku: "S" },
      { sku: "M", tracksInventory: false },
      { sku: "L" },
    ]);
    const tracked = await repo.listVariants({ first: 50, tracked: true }, tenantA);
    expect(tracked.items.map((row) => row.variantId)).toEqual([
      shirt.variantIds[0],
      shirt.variantIds[2],
    ]);
    const untracked = await repo.listVariants({ first: 50, tracked: false }, tenantA);
    expect(untracked.items.map((row) => row.variantId)).toEqual([shirt.variantIds[1]]);
  });

  it("deleted products' variants excluded", async () => {
    const live = await seedProduct(tenantA, "Live", [{ sku: "LIVE" }]);
    await seedProduct(tenantA, "Gone", [{ sku: "GONE" }], { deleted: true });
    const page = await repo.listVariants({ first: 50 }, tenantA);
    expect(page.items.map((row) => row.variantId)).toEqual(live.variantIds);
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

  it("enforcing role: tenant A never reads tenant B's variants or products", async () => {
    const own = await seedProduct(tenantA, "Mine", [{ sku: "MINE" }]);
    const foreign = await seedProduct(tenantB, "Theirs", [{ sku: "THEIRS" }]);
    const seenByA = await runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
      repo.listVariants({ first: 50 }, tenantA, tx),
    );
    expect(seenByA.items.map((row) => row.variantId)).toEqual(own.variantIds);
    // even naming tenant B's tenantId in the where clause yields nothing under tenant A's scope
    const rawB = await runWithRlsEnforced(prisma, tenantA, TABLES, async (tx) => ({
      variants: await tx.productVariant.findMany({ where: { tenantId: tenantB } }),
      products: await tx.product.findMany({ where: { tenantId: tenantB } }),
    }));
    expect(rawB).toEqual({ variants: [], products: [] });
    expect(foreign.variantIds).toHaveLength(1);
  });
});
