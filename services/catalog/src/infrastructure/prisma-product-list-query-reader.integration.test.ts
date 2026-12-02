import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import { PrismaProductRepository } from "./prisma-catalog-repositories";

/**
 * Wave 3a-2 / T4 — real PostgreSQL coverage for the Products page's filtered, explicitly sorted listing (CI only: the
 * job `Migrations + Prisma repository integration` sets `DATABASE_URL_TEST`; skipped everywhere else).
 *
 * The CI connection role is a superuser, so RLS is inert on it. The isolation test therefore runs inside
 * `runWithRlsEnforced` (a throwaway NOLOGIN NOBYPASSRLS role) and asserts, inside that transaction, that the role is
 * neither a superuser nor BYPASSRLS.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const TABLES = [
  { schema: "catalog", table: "products" },
  { schema: "catalog", table: "product_variants" },
] as const;

/** UUIDs that sort in creation order: 00000000-0000-4000-8000-<hex n>. */
const uid = (n: number): string => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;

type PublishState = "draft" | "scheduled" | "published" | "unlisted" | "archived";

describe.runIf(Boolean(databaseUrl))("PrismaProductRepository.listFiltered (integration)", () => {
  // describe.runIf still collects its body when skipped, so nothing may connect (or throw) at collection time.
  let prisma: Database;
  let repo: PrismaProductRepository;
  const tenants: string[] = [];
  let tenantA = "";
  let tenantB = "";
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
    tenantA = `tenant-itest-pl-a-${crypto.randomUUID()}`;
    tenantB = `tenant-itest-pl-b-${crypto.randomUUID()}`;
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
  async function seed(
    tenantId: string,
    name: string,
    options: {
      readonly status?: PublishState;
      readonly brandId?: string;
      readonly productType?: string;
      readonly tags?: readonly string[];
      readonly deleted?: boolean;
    } = {},
  ): Promise<string> {
    sequence += 1;
    const id = uid(base + sequence * 0x100);
    await prisma.product.create({
      data: {
        id,
        tenantId,
        sku: `P-${id}`,
        name,
        slug: `slug-${id}`,
        publishState: options.status ?? "published",
        brandId: options.brandId ?? null,
        productType: options.productType ?? null,
        categoryRefs: [],
        mediaRefs: [],
        tags: [...(options.tags ?? [])],
        deletedAt: options.deleted === true ? new Date() : null,
      },
    });
    await prisma.productVariant.create({
      data: {
        id: uid(base + sequence * 0x100 + 1),
        tenantId,
        productId: id,
        sku: `V-${id}-${tenantId}`,
        priceAmountMinor: 100,
        currency: "USD",
      },
    });
    return id;
  }

  it("status, brandId, productType and tag filters (tags has) in real SQL", async () => {
    const brand = uid(base + 0xfff0);
    const a = await seed(tenantA, "A", {
      status: "draft",
      brandId: brand,
      productType: "Mug",
      tags: ["sale", "summer"],
    });
    const b = await seed(tenantA, "B", { productType: "mugs", tags: ["winter"] });
    const ids = async (filter: Parameters<PrismaProductRepository["listFiltered"]>[0]) =>
      (await repo.listFiltered(filter, {}, tenantA)).items.map((p) => p.id.toString());
    expect(await ids({ status: "draft", sort: "created_asc" })).toEqual([a]);
    expect(await ids({ brandId: brand, sort: "created_asc" })).toEqual([a]);
    expect(await ids({ productType: "MUG", sort: "created_asc" })).toEqual([a]);
    expect(await ids({ tag: "sale", sort: "created_asc" })).toEqual([a]);
    expect(await ids({ tag: "sal", sort: "created_asc" })).toEqual([]);
    expect(await ids({ tag: "winter", sort: "created_asc" })).toEqual([b]);
    expect(await ids({ query: "b", status: "published", sort: "created_asc" })).toEqual([b]);
  });

  it("created_desc and created_asc keyset pages are disjoint with no skips", async () => {
    const created: string[] = [];
    for (let i = 0; i < 25; i += 1) created.push(await seed(tenantA, `P${i}`));
    for (const [sort, expected] of [
      ["created_desc", [...created].reverse()],
      ["created_asc", created],
    ] as const) {
      const seen: string[] = [];
      let after: string | undefined;
      for (let i = 0; i < 5; i += 1) {
        const page = await repo.listFiltered(
          { sort },
          { first: 10, ...(after === undefined ? {} : { after }) },
          tenantA,
        );
        seen.push(...page.items.map((p) => p.id.toString()));
        if (!page.pageInfo.hasNextPage) break;
        after = page.pageInfo.endCursor ?? undefined;
      }
      expect(seen).toEqual(expected);
    }
  });

  it("a deleted or non-matching boundary id is a boundary", async () => {
    const first = await seed(tenantA, "First");
    const gone = await seed(tenantA, "Gone", { deleted: true });
    const last = await seed(tenantA, "Last");
    const desc = await repo.listFiltered({ sort: "created_desc" }, { after: gone }, tenantA);
    expect(desc.items.map((p) => p.id.toString())).toEqual([first]);
    const asc = await repo.listFiltered({ sort: "created_asc" }, { after: gone }, tenantA);
    expect(asc.items.map((p) => p.id.toString())).toEqual([last]);
    const beyond = await repo.listFiltered(
      { sort: "created_asc" },
      { after: uid(base + 0xfffff) },
      tenantA,
    );
    expect(beyond.items).toEqual([]);
  });

  it("archived appears without a status filter", async () => {
    const live = await seed(tenantA, "Live");
    const old = await seed(tenantA, "Old", { status: "archived" });
    const all = await repo.listFiltered({ sort: "created_asc" }, {}, tenantA);
    expect(all.items.map((p) => p.id.toString())).toEqual([live, old]);
    const onlyArchived = await repo.listFiltered(
      { status: "archived", sort: "created_asc" },
      {},
      tenantA,
    );
    expect(onlyArchived.items.map((p) => p.id.toString())).toEqual([old]);
  });

  it("enforcing role: tenant isolation", async () => {
    const probe = await runWithRlsEnforced(
      prisma,
      tenantA,
      TABLES,
      (tx) =>
        tx.$queryRaw<
          { rolbypassrls: boolean; rolsuper: boolean }[]
        >`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(probe).toEqual([{ rolbypassrls: false, rolsuper: false }]);
    const own = await seed(tenantA, "Mine");
    await seed(tenantB, "Theirs");
    const seenByA = await runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
      repo.listFiltered({ sort: "created_desc" }, {}, tenantA, tx),
    );
    expect(seenByA.items.map((p) => p.id.toString())).toEqual([own]);
    const rawB = await runWithRlsEnforced(prisma, tenantA, TABLES, (tx) =>
      tx.product.findMany({ where: { tenantId: tenantB } }),
    );
    expect(rawB).toEqual([]);
  });
});
