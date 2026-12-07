import { Prisma } from "@prisma/client";
import { REFUNDED_EVENT_TYPES } from "../domain/order-statuses";

/**
 * The raw-SQL twins of the order's money record. ONE definition of "what an order totals" and "what
 * was refunded on it", shared by the sales summary, the customer segments and the list's two-step id
 * queries, so the three can never drift (like `order-statuses.ts` does for the event lists).
 *
 * Two rendering modes, both from the same `Prisma.Sql`:
 *  - tagged callers (sales summary, list ids) pass a tenant fragment holding a BOUND value
 *    (`Prisma.sql\`${tenantId}\``) and splice the returned `Sql` into their own tagged query;
 *  - the segment compiler (positional `$n` strings with its own bind arrays) passes the fixed fragment
 *    `Prisma.raw("$1")` and reads `.text` — the fragment then holds no bound values at all, so no
 *    placeholder is ever renumbered. See {@link orderTotalMinorSqlText}.
 *
 * Every table reference carries its own tenant predicate (a raw query has no Prisma `where` for the
 * tenant guard to read). Amount fragments are `bigint` expressions.
 */

/** The only order alias the fragments are written for. Anything else would be spliced into SQL. */
function assertOrderAlias(alias: string): void {
  if (alias !== "o") throw new Error("order-refund-sql fragments only accept the alias `o`");
}

/**
 * The stored `totals.totalMinor`, else the item sum with the bigint cast BEFORE the multiplication. A bigint
 * expression over the order aliased `o`.
 */
export function ORDER_TOTAL_MINOR_SQL(orderAlias: "o", tenant: Prisma.Sql): Prisma.Sql {
  assertOrderAlias(orderAlias);
  return Prisma.sql`COALESCE((o."totals"->>'totalMinor')::bigint, (SELECT COALESCE(SUM(i."unit_price_amount_minor"::bigint * i."quantity"), 0) FROM "orders"."order_items" i WHERE i."order_id" = o."id" AND i."tenant_id" = ${tenant}))`;
}

/** Σ recorded (completed) refunds of the order aliased `o`; 0 when it has none. A bigint expression. */
export function ORDER_REFUNDED_MINOR_SQL(orderAlias: "o", tenant: Prisma.Sql): Prisma.Sql {
  assertOrderAlias(orderAlias);
  return Prisma.sql`COALESCE((SELECT SUM(rf."amount_minor")::bigint FROM "orders"."order_refunds" rf WHERE rf."order_id" = o."id" AND rf."tenant_id" = ${tenant}), 0)`;
}

/**
 * This shop's orders whose recorded refunds are positive but below the order total, with no legacy
 * `refunded`/`refund_requested` event (the legacy rule wins, as in `derivePaymentStatus`). Step one of
 * the two-step `paymentStatus = partially_refunded` list read.
 */
export function PARTIALLY_REFUNDED_ORDER_IDS_SQL(tenantId: string): Prisma.Sql {
  const tenant = Prisma.sql`${tenantId}`;
  return Prisma.sql`SELECT o."id"::text AS "id" FROM "orders"."orders" o JOIN (SELECT "order_id", SUM("amount_minor")::bigint AS "refunded" FROM "orders"."order_refunds" WHERE "tenant_id" = ${tenant} GROUP BY "order_id") r ON r."order_id" = o."id" WHERE o."tenant_id" = ${tenant} AND r."refunded" > 0 AND r."refunded" < ${ORDER_TOTAL_MINOR_SQL("o", tenant)} AND NOT EXISTS (SELECT 1 FROM "orders"."order_events" e WHERE e."order_id" = o."id" AND e."tenant_id" = ${tenant} AND e."type" = ANY(${[...REFUNDED_EVENT_TYPES]}))`;
}

/**
 * This shop's orders with ANY positive recorded refund sum — the exclusion set of the pending (Unpaid)
 * list predicate: an order whose money record shows a refund is never pending, whatever its events say.
 */
export function REFUND_RECORDED_ORDER_IDS_SQL(tenantId: string): Prisma.Sql {
  const tenant = Prisma.sql`${tenantId}`;
  return Prisma.sql`SELECT o."id"::text AS "id" FROM "orders"."orders" o JOIN (SELECT "order_id", SUM("amount_minor")::bigint AS "refunded" FROM "orders"."order_refunds" WHERE "tenant_id" = ${tenant} GROUP BY "order_id") r ON r."order_id" = o."id" WHERE o."tenant_id" = ${tenant} AND r."refunded" > 0`;
}

/**
 * {@link ORDER_TOTAL_MINOR_SQL} as plain text for a positional-parameter compiler whose tenant is
 * always `$1`. The only value ever handed to `Prisma.raw` is the fixed literal `$1`; nothing the
 * caller or a user supplies reaches it.
 */
export function orderTotalMinorSqlText(orderAlias: "o"): string {
  return ORDER_TOTAL_MINOR_SQL(orderAlias, Prisma.raw("$1")).text;
}

/** {@link ORDER_REFUNDED_MINOR_SQL} as plain text for a compiler whose tenant is always `$1`. */
export function orderRefundedMinorSqlText(orderAlias: "o"): string {
  return ORDER_REFUNDED_MINOR_SQL(orderAlias, Prisma.raw("$1")).text;
}
