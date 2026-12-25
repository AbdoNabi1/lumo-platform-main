import { refundHoldsCapacity } from "@platform/payments";
import {
  NO_RETURN_REFUNDS,
  type RefundSettlement,
  type ReturnRefundAttempts,
} from "@platform/returns";

/** What the rule below reads of a `payments.refunds` row. */
export interface ReturnRefundRow {
  readonly id: string;
  readonly intentId: string;
  readonly idempotencyKey: string | null;
  readonly status: string;
  readonly occurredAt: Date;
  readonly sentAt: Date | null;
  readonly failureReason: string | null;
}

const RETURN_REFUND_KEY = /^(.+):refund(?::[1-9]\d*)?$/i;

const isUnconfirmed = (row: ReturnRefundRow): boolean =>
  row.status === "pending" && row.sentAt !== null;

/** Paid beats everything; then an open refund, sent before unsent; then a refused one. */
function settlementOf(rows: readonly ReturnRefundRow[]): {
  readonly settlement: RefundSettlement;
  readonly row: ReturnRefundRow | undefined;
} {
  const completed = rows.find((row) => row.status === "completed");
  if (completed !== undefined) return { settlement: "completed", row: completed };
  const unconfirmed = rows.find(isUnconfirmed);
  if (unconfirmed !== undefined) return { settlement: "unconfirmed", row: unconfirmed };
  const unsent = rows.find((row) => row.status === "pending");
  if (unsent !== undefined) return { settlement: "not_started", row: unsent };
  const [latest] = rows
    .filter((row) => row.status === "failed")
    .sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime());
  return { settlement: latest === undefined ? "not_started" : "refused", row: latest };
}

/**
 * What Payments holds for each of `returnIds`, out of every refund on the payments of their order. A refund belongs to
 * a return by its key alone: `<returnId>:refund`, or `<returnId>:refund:<n>` for an attempt after a refused one.
 */
export function returnRefundAttempts(
  orderRefunds: readonly ReturnRefundRow[],
  returnIds: readonly string[],
  now: Date,
): ReadonlyMap<string, ReturnRefundAttempts> {
  const orderHasUnconfirmed = orderRefunds.some(isUnconfirmed);
  return new Map(
    returnIds.map((returnId) => {
      const own = orderRefunds.filter(
        (row) =>
          RETURN_REFUND_KEY.exec(row.idempotencyKey ?? "")?.[1]?.toLowerCase() ===
          returnId.toLowerCase(),
      );
      const { settlement, row } = settlementOf(own);
      const open = own.find(isUnconfirmed) ?? own.find((one) => one.status === "pending");
      return [
        returnId,
        {
          ...NO_RETURN_REFUNDS,
          settlement,
          paymentIntentId: row?.intentId ?? null,
          refundId: row?.id ?? null,
          openKey: open?.idempotencyKey ?? null,
          openMayStillBeSent:
            open !== undefined && open.sentAt === null && refundHoldsCapacity(open, now),
          attempts: own.length,
          unproven: own.some((one) => one.status === "failed" && one.failureReason === null),
          orderHasUnconfirmed,
        },
      ];
    }),
  );
}
