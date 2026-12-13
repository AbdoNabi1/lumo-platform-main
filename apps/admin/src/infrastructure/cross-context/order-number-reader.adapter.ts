import { runReadScoped, type Database } from "@platform/db";
import type { OrderNumberReader } from "../../interfaces/order-number-reader";

export interface PrismaOrderNumberReaderDeps {
  readonly prisma: Database;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Production `OrderNumberReader` (wave 3b-1b T1-C): `orders.orders.order_number` by id in ONE tenant-scoped query.
 * `order_ref` on the ledger is free TEXT while `orders.orders.id` is a UUID, so ids that are not UUIDs are dropped
 * BEFORE the `id IN` read (they can name no order and would make Postgres reject the whole statement). The tenant
 * predicate sits in the top-level `where` and only `id` + `orderNumber` are selected — no customer data. Read-only;
 * Inventory never writes Orders.
 */
export class PrismaOrderNumberReader implements OrderNumberReader {
  private readonly deps: PrismaOrderNumberReaderDeps;

  constructor(deps: PrismaOrderNumberReaderDeps) {
    this.deps = deps;
  }

  async numbers(
    tenantId: string,
    orderIds: readonly string[],
  ): Promise<ReadonlyMap<string, string>> {
    const ids = [...new Set(orderIds)].filter((id) => UUID.test(id));
    if (ids.length === 0) return new Map();
    const rows = await runReadScoped(this.deps.prisma, tenantId, (client) =>
      client.order.findMany({
        where: { tenantId, id: { in: ids } },
        select: { id: true, orderNumber: true },
      }),
    );
    const numbers = new Map<string, string>();
    for (const row of rows) {
      const number = row.orderNumber.trim();
      if (number.length > 0) numbers.set(row.id, number);
    }
    return numbers;
  }
}

/** Compositions with no database: no order resolves, the history shows "Shipped" without a number. */
export class NoOrderNumbers implements OrderNumberReader {
  numbers(): Promise<ReadonlyMap<string, string>> {
    return Promise.resolve(new Map());
  }
}
