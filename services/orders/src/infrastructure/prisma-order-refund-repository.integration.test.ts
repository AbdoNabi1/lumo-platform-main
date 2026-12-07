import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@platform/db";
import { createTestPrismaClient, runWithRlsEnforced } from "@platform/db/testing";
import { id, refund } from "../testing/order-refund-fixture";
import { PrismaOrderRefundRepository } from "./prisma-order-refund-repository";

const url = process.env["DATABASE_URL_TEST"];
const tables = [{ schema: "orders", table: "order_refunds" }] as const;
describe.runIf(Boolean(url))("order refund repository (Postgres)", () => {
  let prisma: Database;
  let repo: PrismaOrderRefundRepository;
  const tenant = `refund-itest-${crypto.randomUUID()}`;
  const other = `refund-itest-${crypto.randomUUID()}`;
  beforeAll(() => {
    prisma = createTestPrismaClient(url);
    repo = new PrismaOrderRefundRepository({ prisma });
  });
  beforeEach(() => {
    expect.hasAssertions();
  });
  afterAll(async () => {
    await prisma.orderRefund.deleteMany({ where: { tenantId: { in: [tenant, other] } } });
    await prisma.$disconnect();
  });
  it("inserts once per payment id and permits equal amounts on distinct ids", async () => {
    const first = refund(1, { tenantId: tenant });
    await prisma.$transaction(async (tx) => {
      expect(await repo.insertIfAbsent(first, tenant, tx)).toBe(true);
      expect(
        await repo.insertIfAbsent(
          refund(2, { tenantId: tenant, paymentRefundId: first.paymentRefundId }),
          tenant,
          tx,
        ),
      ).toBe(false);
      expect(await repo.insertIfAbsent(refund(3, { tenantId: tenant }), tenant, tx)).toBe(true);
      expect(await repo.listByOrder(tenant, first.orderId, tx)).toHaveLength(2);
      expect(await repo.sumCompletedByOrders(tenant, [first.orderId], tx)).toEqual(
        new Map([[first.orderId, 200]]),
      );
    });
  });
  it("RLS hides another tenant and refuses a cross-tenant insert", async () => {
    const role = await runWithRlsEnforced(
      prisma,
      other,
      tables,
      (tx) =>
        tx.$queryRaw<
          { rolbypassrls: boolean; rolsuper: boolean }[]
        >`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user`,
    );
    expect(role).toEqual([{ rolbypassrls: false, rolsuper: false }]);
    const row = refund(4, { tenantId: tenant });
    await runWithRlsEnforced(prisma, tenant, tables, (tx) => repo.insertIfAbsent(row, tenant, tx));
    const visible = await runWithRlsEnforced(prisma, other, tables, (tx) =>
      repo.listByOrder(tenant, row.orderId, tx),
    );
    expect(visible).toEqual([]);
    await expect(
      runWithRlsEnforced(prisma, other, tables, (tx) =>
        repo.insertIfAbsent(refund(5, { tenantId: tenant }), tenant, tx),
      ),
    ).rejects.toThrow();
  });
  it("executes the migration backfill twice on eligible, failed, pending and orphan payments", async () => {
    const migration = readFileSync(
      resolve(
        process.cwd(),
        "../../packages/db/prisma/schema/migrations/20261212000000_order_refunds/migration.sql",
      ),
      "utf8",
    );
    const statement = migration.match(
      /INSERT INTO "orders"\."order_refunds"[\s\S]*?ON CONFLICT \("tenant_id", "payment_refund_id"\) DO NOTHING;/,
    )?.[0];
    expect(statement).toBeDefined();
    const rollback = new Error("rollback integration seed");
    await expect(
      prisma.$transaction(async (tx) => {
        const orderId = id(50),
          intentId = id(51),
          orphanId = id(52);
        await tx.order.create({
          data: {
            id: orderId,
            tenantId: tenant,
            orderNumber: "backfill-test",
            customerRef: "test",
            currency: "EGP",
          },
        });
        await tx.paymentIntent.createMany({
          data: [
            {
              id: intentId,
              tenantId: tenant,
              orderRef: orderId,
              amountMinor: 1000,
              currency: "EGP",
              status: "captured",
              provider: "cod",
              updatedAt: new Date(),
            },
            {
              id: orphanId,
              tenantId: tenant,
              orderRef: "missing-order",
              amountMinor: 1000,
              currency: "EGP",
              status: "captured",
              provider: "cod",
              updatedAt: new Date(),
            },
          ],
        });
        await tx.refund.createMany({
          data: [
            {
              id: id(60),
              tenantId: tenant,
              intentId,
              amountMinor: 100,
              status: "completed",
              occurredAt: new Date(),
              idempotencyKey: `${orderId}:order-refund`,
            },
            {
              id: id(61),
              tenantId: tenant,
              intentId,
              amountMinor: 200,
              status: "completed",
              occurredAt: new Date(),
              idempotencyKey: null,
            },
            {
              id: id(65),
              tenantId: tenant,
              intentId,
              amountMinor: 50,
              status: "completed",
              occurredAt: new Date(),
              idempotencyKey: "direct-refund",
            },
            {
              id: id(62),
              tenantId: tenant,
              intentId,
              amountMinor: 300,
              status: "failed",
              occurredAt: new Date(),
            },
            {
              id: id(63),
              tenantId: tenant,
              intentId,
              amountMinor: 400,
              status: "pending",
              occurredAt: new Date(),
            },
            {
              id: id(64),
              tenantId: tenant,
              intentId: orphanId,
              amountMinor: 500,
              status: "completed",
              occurredAt: new Date(),
            },
          ],
        });
        expect(await tx.$executeRawUnsafe(statement as string)).toBeGreaterThanOrEqual(3);
        const rows = await tx.orderRefund.findMany({ where: { tenantId: tenant, orderId } });
        expect(rows).toHaveLength(3);
        expect(await tx.$executeRawUnsafe(statement as string)).toBe(0);
        expect(rows.map((row) => row.source).sort()).toEqual([
          "backfill",
          "order_route",
          "payments_route",
        ]);
        expect(await repo.sumCompletedByOrders(tenant, [orderId], tx)).toEqual(
          new Map([[orderId, 350]]),
        );
        throw rollback;
      }),
    ).rejects.toBe(rollback);
  });
});
