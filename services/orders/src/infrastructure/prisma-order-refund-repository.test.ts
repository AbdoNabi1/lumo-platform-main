import { expect, it, vi } from "vitest";
import { id, refund, refundPrismaFixture } from "../testing/order-refund-fixture";
import { PrismaOrderRefundRepository } from "./prisma-order-refund-repository";

it("passes the tenant to every read and skips duplicate inserts", async () => {
  expect.hasAssertions();
  const fake = refundPrismaFixture();
  const repo = new PrismaOrderRefundRepository({ prisma: fake.database });
  const insert = vi.spyOn(fake.client, "$executeRaw");
  const list = vi.spyOn(fake.client.orderRefund, "findMany");
  const sum = vi.spyOn(fake.client.orderRefund, "groupBy");
  const row = refund(1);
  await repo.insertIfAbsent(row, row.tenantId, fake.client);
  await repo.listByOrder(row.tenantId, row.orderId, fake.client);
  await repo.sumCompletedByOrders(row.tenantId, [row.orderId, "bad"], fake.client);
  const call = insert.mock.calls[0];
  expect(call?.[0].join("?")).toContain(
    'ON CONFLICT ("tenant_id", "payment_refund_id") DO NOTHING',
  );
  expect(call?.slice(1)).toEqual([
    row.id,
    row.tenantId,
    row.orderId,
    row.paymentIntentId,
    row.paymentRefundId,
    row.source,
    row.amountMinor,
    row.currency,
    row.refundedAt,
  ]);
  expect(list).toHaveBeenCalledWith({
    where: { tenantId: row.tenantId, orderId: row.orderId },
    orderBy: [{ refundedAt: "asc" }, { id: "asc" }],
  });
  expect(sum).toHaveBeenCalledWith({
    by: ["orderId"],
    where: { tenantId: row.tenantId, orderId: { in: [id(90)] } },
    _sum: { amountMinor: true },
  });
  await expect(repo.insertIfAbsent(row, row.tenantId)).rejects.toThrow(/transaction client/);
  expect(await repo.listByOrder(row.tenantId, "bad", fake.client)).toEqual([]);
});
