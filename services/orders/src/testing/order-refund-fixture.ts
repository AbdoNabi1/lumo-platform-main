import type { Database } from "@platform/db";
import type { OrderRefundInsert, OrderRefundRecord } from "../domain/order-refund-record";

export const id = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
export const refund = (
  n: number,
  overrides: Partial<OrderRefundInsert> = {},
): OrderRefundInsert => ({
  id: id(n),
  tenantId: "tenant-a",
  orderId: id(90),
  paymentIntentId: id(91),
  paymentRefundId: id(n + 100),
  source: "returns",
  amountMinor: 100,
  currency: "EGP",
  refundedAt: new Date(0),
  ...overrides,
});

/** Minimal stateful delegate: models the constraints and filters used by this repository, not RLS. */
export function refundPrismaFixture() {
  const rows: OrderRefundRecord[] = [];
  const client = {
    $executeRaw: (_sql: TemplateStringsArray, ...values: unknown[]) => {
      const [
        rowId,
        tenantId,
        orderId,
        paymentIntentId,
        paymentRefundId,
        source,
        amountMinor,
        currency,
        refundedAt,
      ] = values;
      const row = {
        id: rowId,
        tenantId,
        orderId,
        paymentIntentId,
        paymentRefundId,
        source,
        amountMinor,
        currency,
        refundedAt,
      } as OrderRefundInsert;
      if (
        row.paymentRefundId !== null &&
        rows.some((r) => r.tenantId === row.tenantId && r.paymentRefundId === row.paymentRefundId)
      )
        return Promise.resolve(0);
      if (rows.some((r) => r.id === row.id))
        return Promise.reject(new Error("duplicate primary key"));
      rows.push({ ...row, recordedAt: new Date(0) });
      return Promise.resolve(1);
    },
    orderRefund: {
      findMany: ({ where }: { where: { tenantId: string; orderId: string } }) =>
        Promise.resolve(
          rows
            .filter((r) => r.tenantId === where.tenantId && r.orderId === where.orderId)
            .sort(
              (a, b) => a.refundedAt.getTime() - b.refundedAt.getTime() || a.id.localeCompare(b.id),
            ),
        ),
      groupBy: ({ where }: { where: { tenantId: string; orderId: { in: string[] } } }) => {
        const sums = new Map<string, number>();
        for (const row of rows)
          if (row.tenantId === where.tenantId && where.orderId.in.includes(row.orderId))
            sums.set(row.orderId, (sums.get(row.orderId) ?? 0) + row.amountMinor);
        return Promise.resolve(
          [...sums].map(([orderId, amountMinor]) => ({ orderId, _sum: { amountMinor } })),
        );
      },
    },
  };
  return { client, database: client as unknown as Database };
}
