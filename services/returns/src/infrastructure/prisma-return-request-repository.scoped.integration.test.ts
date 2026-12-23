import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaOutboxStore, type Database, type TransactionClient } from "@platform/db";
import {
  createTestPrismaClient,
  ensureRlsProbeRole,
  runWithRlsEnforced,
  runWithRlsRoleUnscoped,
  setRlsProbeRole,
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

    /** The role/scope the work really runs under, read inside the same transaction. */
    const whoAmI = (tx: TransactionClient) =>
      tx.$queryRaw<
        { role: string; tenant: string | null }[]
      >`SELECT current_user::text AS role, current_setting('app.tenant_id', true) AS tenant`;

    it("the production unit of work run under the NOBYPASSRLS role: the work sees role + tenant GUC, saves and reads back in the SAME transaction, and the row is visible after commit", async () => {
      expect.hasAssertions();
      const repo = repositoryFor(prisma);
      const uow = new PrismaTenantUnitOfWork(prisma);
      const rr = aReturn();
      const inside = await uow.run(tenantA, async (raw) => {
        const tx = raw as TransactionClient;
        // the tenant scope is already applied by the unit of work; ONLY the role is switched here (tenant NOT set again)
        await setRlsProbeRole(tx);
        const identity = (await whoAmI(tx))[0];
        await repo.save(rr, tenantA, tx);
        const readBack = await repo.findById(rr.id.toString(), tenantA, tx);
        return { identity, readBack: readBack?.id.toString() };
      });
      expect(inside.identity).toEqual({ role: "rls_probe", tenant: tenantA });
      expect(inside.readBack).toBe(rr.id.toString());
      // committed: visible to a fresh enforced transaction of the same tenant, invisible to another tenant
      const after = await asTenant(tenantA, (tx) => repo.findById(rr.id.toString(), tenantA, tx));
      expect(after?.id.toString()).toBe(rr.id.toString());
      expect(
        await asTenant(tenantB, (tx) => repo.findById(rr.id.toString(), tenantA, tx)),
      ).toBeNull();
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

    it("a failure under the NOBYPASSRLS role rolls back the row, its attempt and its outbox event, each of which provably existed inside the transaction", async () => {
      expect.hasAssertions();
      const repo = repositoryFor(prisma);
      const uow = new PrismaTenantUnitOfWork(prisma);
      const rr = aReturn();
      const id = rr.id.toString();
      const outboxCount = (tx: TransactionClient) =>
        tx.$queryRaw<
          { n: bigint }[]
        >`SELECT count(*) AS n FROM "platform"."outbox" WHERE "tenant_id" = ${tenantA}`;
      const attemptCount = (tx: TransactionClient) =>
        tx.$queryRaw<
          { n: bigint }[]
        >`SELECT count(*) AS n FROM "returns"."return_attempts" WHERE "return_id" = ${id}::uuid AND "tenant_id" = ${tenantA}`;
      const outboxBefore = Number((await asTenant(tenantA, outboxCount))[0]?.n);
      let inside: { row: boolean; attempts: number; outboxDelta: number } | undefined;
      await expect(
        uow.run(tenantA, async (raw) => {
          const tx = raw as TransactionClient;
          await setRlsProbeRole(tx);
          await repo.save(rr, tenantA, tx);
          // a state change appends an attempt row and an outbox event in the same transaction
          const fresh = await repo.findById(id, tenantA, tx);
          fresh?.approve(crypto.randomUUID(), new Date());
          if (fresh !== null) await repo.save(fresh, tenantA, tx);
          inside = {
            row: (await repo.findById(id, tenantA, tx)) !== null,
            attempts: Number((await attemptCount(tx))[0]?.n),
            outboxDelta: Number((await outboxCount(tx))[0]?.n) - outboxBefore,
          };
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      // the three writes existed BEFORE the failure (otherwise "absent afterwards" proves nothing)
      expect(inside?.row).toBe(true);
      expect(inside?.attempts).toBeGreaterThan(0);
      expect(inside?.outboxDelta).toBeGreaterThan(0);
      // ... and none of them survived it
      expect(await asTenant(tenantA, (tx) => repo.findById(id, tenantA, tx))).toBeNull();
      expect(Number((await asTenant(tenantA, attemptCount))[0]?.n)).toBe(0);
      expect(Number((await asTenant(tenantA, outboxCount))[0]?.n)).toBe(outboxBefore);
    });
  },
);
