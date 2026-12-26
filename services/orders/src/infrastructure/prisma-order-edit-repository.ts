import { runReadScoped, type Database, type TransactionClient } from "@platform/db";
import type { OrderEdit as OrderEditRow, Prisma } from "@prisma/client";
import {
  assertNewOrderEdit,
  parseOrderEditSnapshot,
  type OrderEdit,
} from "../domain/order-edit-record";
import type { OrderEditRepository } from "../domain/order-edit-repository";
import { uuidsOf } from "./order-list-where";

export interface PrismaOrderEditRepositoryDeps {
  readonly prisma: Database;
}

const toDomain = ({ tenantId: _tenant, before, after, ...rest }: OrderEditRow): OrderEdit => ({
  ...rest,
  before: parseOrderEditSnapshot(before),
  after: parseOrderEditSnapshot(after),
});

export class PrismaOrderEditRepository implements OrderEditRepository {
  constructor(private readonly deps: PrismaOrderEditRepositoryDeps) {}

  async insertIfAbsent(row: OrderEdit, tenantId: string, tx: unknown): Promise<boolean> {
    if (tx == null) {
      throw new Error(
        "PrismaOrderEditRepository writes require the unit of work's transaction client (ADR-0003).",
      );
    }
    assertNewOrderEdit(row);
    // ON CONFLICT DO NOTHING: this attempt is stored already.
    const inserted = await (tx as TransactionClient).orderEdit.createMany({
      data: [
        {
          ...row,
          tenantId,
          before: row.before as unknown as Prisma.InputJsonValue,
          after: row.after as unknown as Prisma.InputJsonValue,
        },
      ],
      skipDuplicates: true,
    });
    return inserted.count === 1;
  }

  async findByAttempt(
    attemptId: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<OrderEdit | null> {
    const [uuid] = uuidsOf([attemptId]);
    if (uuid === undefined) return null;
    const row = await this.read(tenantId, tx, (client) =>
      client.orderEdit.findFirst({ where: { tenantId, attemptId: uuid } }),
    );
    return row === null ? null : toDomain(row);
  }

  async listByOrder(
    orderId: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly OrderEdit[]> {
    const [uuid] = uuidsOf([orderId]);
    if (uuid === undefined) return [];
    const rows = await this.read(tenantId, tx, (client) =>
      client.orderEdit.findMany({
        where: { tenantId, orderId: uuid },
        orderBy: [{ createdAt: "asc" }, { attemptId: "asc" }],
      }),
    );
    return rows.map(toDomain);
  }

  private read<T>(
    tenantId: string,
    tx: unknown,
    work: (client: TransactionClient) => Promise<T>,
  ): Promise<T> {
    return tx == null
      ? runReadScoped(this.deps.prisma, tenantId, work)
      : work(tx as TransactionClient);
  }
}
