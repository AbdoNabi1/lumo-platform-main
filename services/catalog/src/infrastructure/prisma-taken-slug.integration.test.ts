import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Database } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { ConflictError } from "@platform/utils";
import { wireCatalog } from "../composition";

/**
 * Real PostgreSQL (CI's `Migrations + Prisma repository integration` job sets `DATABASE_URL_TEST`):
 * a slug the use case's own check cannot see is refused by the unique index, and that refusal is an
 * ordinary conflict, not a failure.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

describe.runIf(Boolean(databaseUrl))("a slug that is already taken (integration)", () => {
  let prisma: Database;
  let catalog: ReturnType<typeof wireCatalog>;
  const tenantId = `tenant-itest-slug-${crypto.randomUUID()}`;

  beforeAll(() => {
    prisma = createTestPrismaClient(databaseUrl);
    catalog = wireCatalog({
      prisma,
      serializer: new InMemoryEventSerializer(),
      idGenerator: { generate: () => crypto.randomUUID() },
      clock: { now: () => new Date("2026-12-30T12:00:00.000Z") },
    });
  });

  afterAll(async () => {
    await prisma.category.deleteMany({ where: { tenantId } });
    await prisma.brand.deleteMany({ where: { tenantId } });
    await prisma.collection.deleteMany({ where: { tenantId } });
    await prisma.outboxEntry.deleteMany({ where: { tenantId } });
    await prisma.$disconnect();
  });

  it("refuses a second category with the same slug as a conflict", async () => {
    const input = { tenantId, name: "أحذية", slug: "shoes" };
    expect((await catalog.categories.create(input)).status).toBe(201);
    await expect(catalog.categories.create(input)).rejects.toBeInstanceOf(ConflictError);
    expect(await prisma.category.count({ where: { tenantId, slug: "shoes" } })).toBe(1);
  });

  // The sentences the admin screens read as "this handle is taken" (`toCreateState`).
  it.each(["brand", "category", "collection"] as const)(
    "refuses the slug of a deleted %s as a conflict that says so",
    async (kind) => {
      const controller = {
        brand: catalog.brands,
        category: catalog.categories,
        collection: catalog.collections,
      }[kind];
      const input = { tenantId, name: "Nike", slug: `deleted-${kind}` };
      expect((await controller.create(input)).status).toBe(201);
      const gone = { where: { tenantId, slug: input.slug }, data: { deletedAt: new Date() } };
      if (kind === "brand") await prisma.brand.updateMany(gone);
      else if (kind === "category") await prisma.category.updateMany(gone);
      else await prisma.collection.updateMany(gone);
      const again = controller.create(input);
      await expect(again).rejects.toBeInstanceOf(ConflictError);
      await expect(again).rejects.toThrow(`A ${kind} with this slug already exists`);
    },
  );
});
