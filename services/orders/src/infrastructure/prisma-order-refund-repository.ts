import { runReadScoped, type Database, type TransactionClient } from "@platform/db";
import {
  assertOrderRefundInsert,
  type OrderRefundInsert,
  type OrderRefundRecord,
  type OrderRefundSource,
} from "../domain/order-refund-record";
import type { OrderRefundRepository } from "../domain/order-refund-repository";
import { uuidsOf } from "./order-list-where";

export interface PrismaOrderRefundRepositoryDeps {
  readonly prisma: Database;
}

export class PrismaOrderRefundRepository implements OrderRefundRepository {
  constructor(private readonly deps: PrismaOrderRefundRepositoryDeps) {}

  async insertIfAbsent(
    record: OrderRefundInsert,
    tenantId: string,
    tx?: unknown,
  ): Promise<boolean> {
    if (tx == null)
      throw new Error(
        "PrismaOrderRefundRepository.insertIfAbsent requires the unit of work's transaction client (ADR-0003).",
      );
    assertOrderRefundInsert(record, tenantId);
    const count = await (tx as TransactionClient).$executeRaw`
      INSERT INTO "orders"."order_refunds"
        ("id", "tenant_id", "order_id", "payment_intent_id", "payment_refund_id", "source", "amount_minor", "currency", "refunded_at")
      VALUES (${record.id}::uuid, ${record.tenantId}, ${record.orderId}::uuid,
        ${record.paymentIntentId}::uuid, ${record.paymentRefundId}::uuid, ${record.source},
        ${record.amountMinor}, ${record.currency}, ${record.refundedAt})
      ON CONFLICT ("tenant_id", "payment_refund_id") DO NOTHING`;
    return count === 1;
  }

  async listByOrder(
    tenantId: string,
    orderId: string,
    tx?: unknown,
  ): Promise<readonly OrderRefundRecord[]> {
    const [id] = uuidsOf([orderId]);
    if (id === undefined) return [];
    const read = (client: TransactionClient) =>
      client.orderRefund.findMany({
        where: { tenantId, orderId: id },
        orderBy: [{ refundedAt: "asc" }, { id: "asc" }],
      });
    const rows =
      tx == null
        ? await runReadScoped(this.deps.prisma, tenantId, read)
        : await read(tx as TransactionClient);
    return rows.map((row) => ({ ...row, source: row.source as OrderRefundSource }));
  }

  async sumCompletedByOrders(
    tenantId: string,
    orderIds: readonly string[],
    tx?: unknown,
  ): Promise<ReadonlyMap<string, number>> {
    const ids = uuidsOf(orderIds);
    if (ids.length === 0) return new Map();
    const read = (client: TransactionClient) =>
      client.orderRefund.groupBy({
        by: ["orderId"],
        where: { tenantId, orderId: { in: ids } },
        _sum: { amountMinor: true },
      });
    const rows =
      tx == null
        ? await runReadScoped(this.deps.prisma, tenantId, read)
        : await read(tx as TransactionClient);
    return new Map(rows.map((row) => [row.orderId, row._sum.amountMinor ?? 0]));
  }
}
