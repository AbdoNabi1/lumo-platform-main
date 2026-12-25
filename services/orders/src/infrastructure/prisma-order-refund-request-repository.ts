import { runReadScoped, type Database, type Prisma, type TransactionClient } from "@platform/db";
import {
  assertNewRefundRequest,
  REFUND_REQUEST_STATES,
  refundRequestMayMove,
  type OrderRefundRequest,
  type RefundLineSource,
  type RefundRequestState,
} from "../domain/order-refund-request";
import type { OrderRefundRequestRepository } from "../domain/order-refund-request-repository";
import { uuidsOf } from "./order-list-where";

export interface PrismaOrderRefundRequestRepositoryDeps {
  readonly prisma: Database;
}

interface RequestRow extends Omit<OrderRefundRequest, "state" | "lines"> {
  readonly tenantId: string;
  readonly state: string;
  readonly lines: readonly {
    readonly orderItemId: string;
    readonly source: string;
    readonly quantity: number;
    readonly amountMinor: number;
    readonly restockItemId: string | null;
    readonly restockWarehouseId: string | null;
    readonly restockedQuantity: number | null;
  }[];
}

/** The table's CHECKs pin `state` and `source`, so the casts read what the database already refused to mix up. */
function toRequest({ tenantId: _tenant, lines, state, ...row }: RequestRow): OrderRefundRequest {
  return {
    ...row,
    state: state as RefundRequestState,
    lines: lines.map((line) => ({
      orderItemId: line.orderItemId,
      from: line.source as RefundLineSource,
      quantity: line.quantity,
      amountMinor: line.amountMinor,
      // the table's CHECK keeps the two together
      ...(line.restockItemId !== null && line.restockWarehouseId !== null
        ? {
            restock: {
              itemId: line.restockItemId,
              warehouseId: line.restockWarehouseId,
              quantity: line.restockedQuantity,
            },
          }
        : {}),
    })),
  };
}

const include = {
  lines: { orderBy: [{ orderItemId: "asc" }, { source: "asc" }] },
} satisfies Prisma.OrderRefundRequestInclude;

export class PrismaOrderRefundRequestRepository implements OrderRefundRequestRepository {
  constructor(private readonly deps: PrismaOrderRefundRequestRepositoryDeps) {}

  async insertIfAbsent(
    request: OrderRefundRequest,
    tenantId: string,
    tx: unknown,
  ): Promise<boolean> {
    const client = this.requireTx(tx);
    assertNewRefundRequest(request);
    const { lines, ...row } = request;
    // ON CONFLICT DO NOTHING: the attempt id or the refund key is already there.
    const inserted = await client.orderRefundRequest.createMany({
      data: [{ ...row, tenantId }],
      skipDuplicates: true,
    });
    if (inserted.count === 0) return false;
    if (lines.length > 0) {
      await client.orderRefundRequestLine.createMany({
        data: lines.map(({ from, restock, ...line }) => ({
          ...line,
          restockItemId: restock?.itemId ?? null,
          restockWarehouseId: restock?.warehouseId ?? null,
          source: from,
          tenantId,
          requestId: request.id,
        })),
      });
    }
    return true;
  }

  async findById(id: string, tenantId: string, tx?: unknown): Promise<OrderRefundRequest | null> {
    const [uuid] = uuidsOf([id]);
    if (uuid === undefined) return null;
    const row = await this.scoped(tenantId, tx, (client) =>
      client.orderRefundRequest.findFirst({ where: { tenantId, id: uuid }, include }),
    );
    return row === null ? null : toRequest(row);
  }

  async findByKey(
    refundKey: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<OrderRefundRequest | null> {
    const row = await this.scoped(tenantId, tx, (client) =>
      client.orderRefundRequest.findFirst({ where: { tenantId, refundKey }, include }),
    );
    return row === null ? null : toRequest(row);
  }

  async listByOrder(
    orderId: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<readonly OrderRefundRequest[]> {
    const [uuid] = uuidsOf([orderId]);
    if (uuid === undefined) return [];
    const rows = await this.scoped(tenantId, tx, (client) =>
      client.orderRefundRequest.findMany({
        where: { tenantId, orderId: uuid },
        include,
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
    );
    return rows.map(toRequest);
  }

  async settle(
    id: string,
    to: "done" | "void",
    at: Date,
    tenantId: string,
    tx: unknown,
  ): Promise<boolean> {
    const updated = await this.requireTx(tx).orderRefundRequest.updateMany({
      where: {
        tenantId,
        id,
        state: { in: REFUND_REQUEST_STATES.filter((from) => refundRequestMayMove(from, to)) },
      },
      data: { state: to, settledAt: at },
    });
    return updated.count === 1;
  }

  async recordRestocked(
    id: string,
    lines: readonly { readonly orderItemId: string; readonly quantity: number }[],
    tenantId: string,
    tx: unknown,
  ): Promise<void> {
    const client = this.requireTx(tx);
    for (const { orderItemId, quantity } of lines) {
      const updated = await client.orderRefundRequestLine.updateMany({
        where: {
          tenantId,
          requestId: id,
          orderItemId,
          source: "fulfilled",
          restockItemId: { not: null },
        },
        data: { restockedQuantity: quantity },
      });
      if (updated.count !== 1) throw new Error("the refund line has no restock to record");
    }
  }

  private requireTx(tx: unknown): TransactionClient {
    if (tx == null) {
      throw new Error(
        "PrismaOrderRefundRequestRepository writes require the unit of work's transaction client (ADR-0003).",
      );
    }
    return tx as TransactionClient;
  }

  private scoped<T>(
    tenantId: string,
    tx: unknown,
    read: (client: TransactionClient) => Promise<T>,
  ): Promise<T> {
    return tx == null
      ? runReadScoped(this.deps.prisma, tenantId, read)
      : read(tx as TransactionClient);
  }
}
