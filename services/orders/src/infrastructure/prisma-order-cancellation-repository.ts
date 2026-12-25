import { runReadScoped, type Database, type TransactionClient } from "@platform/db";
import {
  assertNewCancellation,
  type CancelReason,
  type OrderCancellation,
} from "../domain/order-cancellation";
import type { OrderCancellationRepository } from "../domain/order-cancellation-repository";
import { uuidsOf } from "./order-list-where";

export interface PrismaOrderCancellationRepositoryDeps {
  readonly prisma: Database;
}

export class PrismaOrderCancellationRepository implements OrderCancellationRepository {
  constructor(private readonly deps: PrismaOrderCancellationRepositoryDeps) {}

  async insertIfAbsent(row: OrderCancellation, tenantId: string, tx: unknown): Promise<boolean> {
    if (tx == null) {
      throw new Error(
        "PrismaOrderCancellationRepository writes require the unit of work's transaction client (ADR-0003).",
      );
    }
    assertNewCancellation(row);
    // ON CONFLICT DO NOTHING: the order already has one.
    const inserted = await (tx as TransactionClient).orderCancellation.createMany({
      data: [{ ...row, tenantId }],
      skipDuplicates: true,
    });
    return inserted.count === 1;
  }

  async findByOrder(
    orderId: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<OrderCancellation | null> {
    const [uuid] = uuidsOf([orderId]);
    if (uuid === undefined) return null;
    const read = (client: TransactionClient) =>
      client.orderCancellation.findFirst({ where: { tenantId, orderId: uuid } });
    const row = await (tx == null
      ? runReadScoped(this.deps.prisma, tenantId, read)
      : read(tx as TransactionClient));
    if (row === null) return null;
    const { tenantId: _tenant, reason, ...rest } = row;
    // The table's CHECK pins `reason`.
    return { ...rest, reason: reason as CancelReason };
  }
}
