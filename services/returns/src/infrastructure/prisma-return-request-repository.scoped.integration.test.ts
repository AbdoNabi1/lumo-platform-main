import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaOutboxStore, type Database, type TransactionClient } from "@platform/db";
import {
  createTestPrismaClient,
  ensureRlsProbeRole,
  runWithRlsEnforced,
  runWithRlsRoleUnscoped,
} from "@platform/db/testing";
import { ProductRef, UniqueEntityId } from "@platform/domain";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { OutboxWriter, rootEventContext } from "@platform/messaging";
import { ReturnRequest } from "../domain/return-request";
import { ReturnItem } from "../domain/value-objects/return-item";
import { ReturnReason } from "../domain/value-objects/return-reason";
import { PrismaReturnRequestRepository } from "./prisma-return-request-repository";
import { PrismaTenantUnitOfWork } from "./prisma-tenant-unit-of-work";
import { ReturnsEventTranslator } from "./returns-event-translator";

/**
 * Wave 3b-1b-3 / T2a: the REAL Postgres, under the NOBYPASSRLS probe role, proves WHY Returns needs its tenant-scoped
 * unit of work and that it holds: a write and read in tenant A's scope work; tenant B cannot see or update them; an
 * UNSCOPED transaction under the probe role sees nothing and fails the WITH CHECK; a rollback leaves no row, no
 * attempt and no outbox row. HONESTLY GATED on `DATABASE_URL_TEST` (CI's disposable Postgres; never Supabase).
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const TABLES = [
  { schema: "returns", table: "return_requests" },
  { schema: "returns", table: "return_attempts" },
  { schema: "platform", table: "outbox" },
] as const;

describe.runIf(Boolean(databaseUrl))(
  "PrismaReturnRequestRepository (scoped, RLS probe role)",
  () => {
    let prisma: Database;
    const run = crypto.randomUUID().slice(0, 8);
    const tenantA = `tenant-scoped-a-${run}`;
    const tenantB = `tenant-scoped-b-${run}`;

    beforeAll(async () => {
      prisma = createTestPrismaClient(databaseUrl);
      await ensureRlsProbeRole(prisma, TABLES);
    });
    afterAll(async () => {
      await prisma.$disconnect();
    });

    function repositoryFor(client: Database) {
      const outbox = new OutboxWriter({
        store: new PrismaOutboxStore(client),
        translator: new ReturnsEventTranslator(),
        serializer: new InMemoryEventSerializer(),
        clock: { now: () => new Date("2026-12-10T00:00:00.000Z") },
        producer: "returns",
      });
      return new PrismaReturnRequestRepository({
        prisma: client,
        outbox,
        context: rootEventContext({ generate: () => crypto.randomUUID() }),
      });
    }

    function aReturn(): ReturnRequest {
      const product = ProductRef.create(crypto.randomUUID());
      const reason = ReturnReason.create("defective");
      if (!product.ok || !reason.ok) throw new Error("test setup");
      const lineRef = crypto.randomUUID();
      return ReturnRequest.create(UniqueEntityId.from(crypto.randomUUID()), crypto.randomUUID(), [
        ReturnItem.create(UniqueEntityId.from(lineRef), lineRef, product.value, 1, reason.value),
      ]);
    }

    const asTenant = <T>(tenantId: string, fn: (tx: TransactionClient) => Promise<T>): Promise<T> =>
      runWithRlsEnforced(prisma, tenantId, TABLES, fn);

    it("a write and a read through PrismaTenantUnitOfWork run in tenant A's scope; the scope is applied before the work", async () => {
      expect.hasAssertions();
      const repo = repositoryFor(prisma);
      const uow = new PrismaTenantUnitOfWork(prisma);
      const rr = aReturn();
      await uow.run(tenantA, (tx) => repo.save(rr, tenantA, tx));
      const seen = await asTenant(tenantA, (tx) => repo.findById(rr.id.toString(), tenantA, tx));
      expect(seen?.id.toString()).toBe(rr.id.toString());
      const scope = await uow.run(
        tenantA,
        (tx) =>
          (tx as TransactionClient).$queryRaw<
            { t: string }[]
          >`SELECT current_setting('app.tenant_id', true) AS t`,
      );
      expect(scope[0]?.t).toBe(tenantA);
    });

    it("tenant B cannot read or update tenant A's rows, even naming A's id and tenant", async () => {
      expect.hasAssertions();
      const repo = repositoryFor(prisma);
      const uow = new PrismaTenantUnitOfWork(prisma);
      const rr = aReturn();
      await uow.run(tenantA, (tx) => repo.save(rr, tenantA, tx));
      expect(
        await asTenant(tenantB, (tx) => repo.findById(rr.id.toString(), tenantA, tx)),
      ).toBeNull();
      expect(await asTenant(tenantB, (tx) => repo.listByOrder(rr.orderRef, tenantA, tx))).toEqual(
        [],
      );
      const loaded = await asTenant(tenantA, (tx) => repo.findById(rr.id.toString(), tenantA, tx));
      loaded?.approve(crypto.randomUUID(), new Date());
      await expect(
        asTenant(tenantB, (tx) =>
          loaded === null ? Promise.resolve() : repo.save(loaded, tenantA, tx),
        ),
      ).rejects.toThrow();
      const after = await asTenant(tenantA, (tx) => repo.findById(rr.id.toString(), tenantA, tx));
      expect(after?.status.value).toBe("requested");
    });

    it("an UNSCOPED transaction under the probe role sees zero rows and fails the WITH CHECK on insert — the reason the scoped unit of work is required", async () => {
      expect.hasAssertions();
      const repo = repositoryFor(prisma);
      const uow = new PrismaTenantUnitOfWork(prisma);
      const rr = aReturn();
      await uow.run(tenantA, (tx) => repo.save(rr, tenantA, tx));
      const visible = await runWithRlsRoleUnscoped(prisma, TABLES, (tx) =>
        repo.findById(rr.id.toString(), tenantA, tx),
      );
      expect(visible).toBeNull();
      await expect(
        runWithRlsRoleUnscoped(prisma, TABLES, (tx) => repo.save(aReturn(), tenantA, tx)),
      ).rejects.toThrow();
    });

    it("a thrown failure rolls back everything: no return row, no attempt row, no outbox row", async () => {
      expect.hasAssertions();
      const repo = repositoryFor(prisma);
      const uow = new PrismaTenantUnitOfWork(prisma);
      const rr = aReturn();
      const count = (tx: TransactionClient) =>
        tx.$queryRaw<
          { n: bigint }[]
        >`SELECT count(*) AS n FROM "platform"."outbox" WHERE "tenant_id" = ${tenantA}`;
      const outboxBefore = Number((await asTenant(tenantA, count))[0]?.n);
      await expect(
        uow.run(tenantA, async (tx) => {
          await repo.save(rr, tenantA, tx);
          // a state change appends an attempt row and an outbox event in the same transaction
          const fresh = await repo.findById(rr.id.toString(), tenantA, tx);
          fresh?.approve(crypto.randomUUID(), new Date());
          if (fresh !== null) await repo.save(fresh, tenantA, tx);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(
        await asTenant(tenantA, (tx) => repo.findById(rr.id.toString(), tenantA, tx)),
      ).toBeNull();
      const attempts = await asTenant(
        tenantA,
        (tx) =>
          tx.$queryRaw<
            { n: bigint }[]
          >`SELECT count(*) AS n FROM "returns"."return_attempts" WHERE "return_id" = ${rr.id.toString()}::uuid`,
      );
      expect(Number(attempts[0]?.n)).toBe(0);
      expect(Number((await asTenant(tenantA, count))[0]?.n)).toBe(outboxBefore);
    });
  },
);
