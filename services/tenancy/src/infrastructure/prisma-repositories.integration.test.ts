import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, PrismaUnitOfWork, runInTenantTransaction } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import { UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { Tenant } from "../domain/tenant";
import { TenantSlug } from "../domain/value-objects/tenant-slug";
import { Workspace } from "../domain/workspace";
import { TenancyEventTranslator } from "./tenancy-event-translator";
import {
  PrismaStaffDirectoryRepository,
  PrismaTenantRepository,
  PrismaWorkspaceRepository,
} from "./prisma-repositories";

/**
 * Phase 4 T4.15 — real PostgreSQL coverage for the new `list` reads and `findCurrent`'s
 * production-first tie-break, following the same reference pattern as
 * `services/reviews/src/infrastructure/prisma-review-repository.integration.test.ts`.
 *
 *   DATABASE_URL_TEST=postgresql://lumo:lumo@localhost:5432/lumo_test pnpm --filter @platform/tenancy test
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

describe.runIf(Boolean(databaseUrl))("Prisma Tenancy repositories (integration)", () => {
  const clock: Clock = { now: () => new Date("2026-08-30T00:00:00.000Z") };
  const ids: IdGenerator = { generate: () => crypto.randomUUID() };

  function wire(tenantId: string) {
    const prisma = createTestPrismaClient(databaseUrl);
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(prisma),
      translator: new TenancyEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "tenancy",
    });
    const context = rootEventContext(ids, tenantId);
    const tenants = new PrismaTenantRepository({ prisma, tenantId, outbox, context });
    const workspaces = new PrismaWorkspaceRepository({ prisma, tenantId, outbox, context });
    const unitOfWork = new PrismaUnitOfWork(prisma);
    return {
      prisma,
      tenants,
      workspaces,
      saveTenant: (t: Tenant) => unitOfWork.run((tx) => tenants.save(t, tx)),
      saveWorkspace: (w: Workspace) => unitOfWork.run((tx) => workspaces.save(w, tx)),
    };
  }

  it("PrismaTenantRepository.list filters by tenantId and paginates", async () => {
    const tenantId = `tenant-itest-tenants-${crypto.randomUUID()}`;
    const { prisma, tenants, saveTenant } = wire(tenantId);
    for (let i = 0; i < 2; i += 1) {
      const slug = TenantSlug.create(`acme-${i}-${crypto.randomUUID().slice(0, 8)}`);
      if (!slug.ok) throw new Error("test setup: invalid slug");
      await saveTenant(
        Tenant.create(
          UniqueEntityId.from(ids.generate()),
          slug.value,
          "Acme Inc",
          "pooled",
          ids.generate(),
          clock.now(),
        ),
      );
    }
    const page = await tenants.list({ first: 10 });
    expect(page.items).toHaveLength(2);
    await prisma.$disconnect();
  });

  it("PrismaWorkspaceRepository.findCurrent prefers an active production workspace", async () => {
    const tenantId = `tenant-itest-workspaces-${crypto.randomUUID()}`;
    const { prisma, workspaces, saveWorkspace } = wire(tenantId);

    await saveWorkspace(
      Workspace.create(
        UniqueEntityId.from(ids.generate()),
        "some-tenant-ref",
        "staging",
        "Staging",
        ids.generate(),
        clock.now(),
      ),
    );
    await saveWorkspace(
      Workspace.create(
        UniqueEntityId.from(ids.generate()),
        "some-tenant-ref",
        "production",
        "Main",
        ids.generate(),
        clock.now(),
      ),
    );

    const current = await workspaces.findCurrent();
    expect(current?.env).toBe("production");

    const page = await workspaces.list({ first: 10 });
    expect(page.items).toHaveLength(2);
    await prisma.$disconnect();
  });
});

/**
 * PA-1 Task 2 — platform merchant search against a real PostgreSQL: LIKE wildcards are matched
 * literally (§R OQ-9 arbiter: if the installed Prisma already escapes `contains`, the manual escape in
 * `PrismaTenantRepository.search` double-escapes and these tests fail — then drop the manual escape,
 * never these assertions) and the owner is the earliest staff-directory row of a shop.
 */
describe.runIf(Boolean(databaseUrl))("platform merchant search", () => {
  const clock: Clock = { now: () => new Date("2026-08-30T00:00:00.000Z") };
  const ids: IdGenerator = { generate: () => crypto.randomUUID() };

  function wire() {
    const run = crypto.randomUUID().slice(0, 8);
    const tenantId = `platform-itest-search-${run}`;
    const prisma = createTestPrismaClient(databaseUrl);
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(prisma),
      translator: new TenancyEventTranslator(),
      serializer: new InMemoryEventSerializer(),
      clock,
      producer: "tenancy",
    });
    const context = rootEventContext(ids, tenantId);
    const deps = { prisma, tenantId, outbox, context };
    const tenants = new PrismaTenantRepository(deps);
    const staffDirectory = new PrismaStaffDirectoryRepository(deps);
    const unitOfWork = new PrismaUnitOfWork(prisma);
    let counter = 0;
    return {
      run,
      prisma,
      tenants,
      staffDirectory,
      addTenant: async (name: string): Promise<string> => {
        counter += 1;
        const id = ids.generate();
        const slug = TenantSlug.create(`itest-${run}-${counter}`);
        if (!slug.ok) throw new Error("test setup: invalid slug");
        const tenant = Tenant.create(
          UniqueEntityId.from(id),
          slug.value,
          name,
          "pooled",
          ids.generate(),
          clock.now(),
        );
        await unitOfWork.run((tx) => tenants.save(tenant, tx));
        return id;
      },
      addStaff: (email: string, shopRef: string, createdAt: Date) =>
        runInTenantTransaction(prisma, tenantId, async (client) => {
          await client.staffDirectoryEntry.create({
            data: {
              tenantId,
              email,
              shopRef,
              ownerExternalId: `ext-${email}`,
              status: "active",
              createdAt,
            },
          });
        }),
    };
  }

  async function seedWildcardNames(h: ReturnType<typeof wire>) {
    for (const name of ["50% off", "50 off", "a_b", "axb", "back\\slash", "backslash"]) {
      await h.addTenant(name);
    }
  }

  async function namesFor(h: ReturnType<typeof wire>, text: string): Promise<string[]> {
    const result = await h.tenants.search({ text, limit: 100 });
    return result.items.map((record) => record.tenant.name).sort();
  }

  it("matches a literal percent sign, not a wildcard", async () => {
    const h = wire();
    await seedWildcardNames(h);
    expect(await namesFor(h, "50%")).toEqual(["50% off"]);
    await h.prisma.$disconnect();
  });

  it("matches a literal underscore, not a single-character wildcard", async () => {
    const h = wire();
    await seedWildcardNames(h);
    expect(await namesFor(h, "a_b")).toEqual(["a_b"]);
    await h.prisma.$disconnect();
  });

  it("matches a literal backslash", async () => {
    const h = wire();
    await seedWildcardNames(h);
    expect(await namesFor(h, "back\\slash")).toEqual(["back\\slash"]);
    await h.prisma.$disconnect();
  });

  it("picks the owner by the earliest createdAt, whatever the insertion order", async () => {
    const h = wire();
    const shop = ids.generate();
    await h.addStaff(`later-${h.run}@x.test`, shop, new Date("2026-01-02T00:00:00.000Z"));
    await h.addStaff(`earlier-${h.run}@x.test`, shop, new Date("2026-01-01T00:00:00.000Z"));
    const owners = await h.staffDirectory.ownerEmailsOf([shop]);
    expect(owners.get(shop)).toBe(`earlier-${h.run}@x.test`);
    await h.prisma.$disconnect();
  });

  it("breaks an equal createdAt by the smaller email", async () => {
    const h = wire();
    const shop = ids.generate();
    const at = new Date("2026-01-01T00:00:00.000Z");
    await h.addStaff(`b-${h.run}@x.test`, shop, at);
    await h.addStaff(`a-${h.run}@x.test`, shop, at);
    const owners = await h.staffDirectory.ownerEmailsOf([shop, ids.generate()]);
    expect(owners.get(shop)).toBe(`a-${h.run}@x.test`);
    expect(owners.size).toBe(1);
    await h.prisma.$disconnect();
  });
});
