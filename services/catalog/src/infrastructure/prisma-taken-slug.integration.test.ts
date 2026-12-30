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
    await prisma.outboxEntry.deleteMany({ where: { tenantId } });
    await prisma.$disconnect();
  });

  it("refuses a second category with the same slug as a conflict", async () => {
    const input = { tenantId, name: "أحذية", slug: "shoes" };
    expect((await catalog.categories.create(input)).status).toBe(201);
    await expect(catalog.categories.create(input)).rejects.toBeInstanceOf(ConflictError);
    expect(await prisma.category.count({ where: { tenantId } })).toBe(1);
  });

  it("refuses the slug of a deleted brand as a conflict", async () => {
    const input = { tenantId, name: "Nike", slug: "nike" };
    expect((await catalog.brands.create(input)).status).toBe(201);
    await prisma.brand.updateMany({ where: { tenantId }, data: { deletedAt: new Date() } });
    await expect(catalog.brands.create(input)).rejects.toBeInstanceOf(ConflictError);
  });
});
