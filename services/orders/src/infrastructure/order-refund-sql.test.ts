import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { REFUNDED_EVENT_TYPES } from "../domain/order-statuses";
import {
  ORDER_REFUNDED_MINOR_SQL,
  ORDER_TOTAL_MINOR_SQL,
  orderRefundedMinorSqlText,
  orderTotalMinorSqlText,
  PARTIALLY_REFUNDED_ORDER_IDS_SQL,
  REFUND_RECORDED_ORDER_IDS_SQL,
} from "./order-refund-sql";

const TENANT = "tenant-a";
const HOSTILE = `t'; DROP TABLE "orders"."orders"; --`;

/** Every `"orders"."<table>"` reference must be followed by its own tenant predicate. */
function tenantPredicates(text: string): number {
  return (text.match(/"tenant_id" = \$\d+/g) ?? []).length;
}

describe("ORDER_TOTAL_MINOR_SQL / ORDER_REFUNDED_MINOR_SQL — tagged mode (bound tenant)", () => {
  it("binds the tenant as a value, never as text, and names it on every table reference", () => {
    expect.hasAssertions();
    const total = ORDER_TOTAL_MINOR_SQL("o", Prisma.sql`${HOSTILE}`);
    expect(total.values).toEqual([HOSTILE]);
    expect(total.text).not.toContain("DROP TABLE");
    expect(total.text).toContain('"orders"."order_items"');
    expect(tenantPredicates(total.text)).toBe(1);
    const refunded = ORDER_REFUNDED_MINOR_SQL("o", Prisma.sql`${HOSTILE}`);
    expect(refunded.values).toEqual([HOSTILE]);
    expect(refunded.text).not.toContain("DROP TABLE");
    expect(refunded.text).toContain('"orders"."order_refunds"');
    expect(tenantPredicates(refunded.text)).toBe(1);
  });

  it("is the specified total (totals.totalMinor, else the item sum cast before the multiplication) and bigint refunds", () => {
    expect.hasAssertions();
    const total = ORDER_TOTAL_MINOR_SQL("o", Prisma.sql`${TENANT}`).text;
    expect(total).toContain(`(o."totals"->>'totalMinor')::bigint`);
    expect(total).toContain('SUM(i."unit_price_amount_minor"::bigint * i."quantity")');
    const refunded = ORDER_REFUNDED_MINOR_SQL("o", Prisma.sql`${TENANT}`).text;
    expect(refunded).toContain('SUM(rf."amount_minor")::bigint');
    expect(refunded).toContain(", 0)");
  });

  it("splices into an outer tagged query with the outer values numbered after its own", () => {
    expect.hasAssertions();
    const outer = Prisma.sql`SELECT ${ORDER_TOTAL_MINOR_SQL("o", Prisma.sql`${TENANT}`)} WHERE x = ${"first"}`;
    expect(outer.values).toEqual([TENANT, "first"]);
    expect(outer.text).toContain('"tenant_id" = $1');
    expect(outer.text).toContain("x = $2");
  });

  it("refuses any alias but the literal o (the alias is spliced as text)", () => {
    expect.hasAssertions();
    expect(() => ORDER_TOTAL_MINOR_SQL("o; DROP" as "o", Prisma.sql`${TENANT}`)).toThrow();
    expect(() => ORDER_REFUNDED_MINOR_SQL("x" as "o", Prisma.sql`${TENANT}`)).toThrow();
  });
});

describe("segment rendering mode (fixed $1, no fragment-bound values)", () => {
  it("renders the fragments as text with $1 and holds no bound values", () => {
    expect.hasAssertions();
    const total = ORDER_TOTAL_MINOR_SQL("o", Prisma.raw("$1"));
    expect(total.values).toEqual([]);
    expect(total.text).toContain('i."tenant_id" = $1');
    expect(total.text).not.toMatch(/\$[2-9]/);
    expect(orderTotalMinorSqlText("o")).toBe(total.text);
    const refunded = ORDER_REFUNDED_MINOR_SQL("o", Prisma.raw("$1"));
    expect(refunded.values).toEqual([]);
    expect(refunded.text).toContain('rf."tenant_id" = $1');
    expect(orderRefundedMinorSqlText("o")).toBe(refunded.text);
  });
});

describe("the two id queries", () => {
  it("bind the tenant (and the legacy refund event types) as values; tenant on every table", () => {
    expect.hasAssertions();
    const partial = PARTIALLY_REFUNDED_ORDER_IDS_SQL(HOSTILE);
    expect(partial.text).not.toContain("DROP TABLE");
    expect(partial.values.filter((value) => value === HOSTILE).length).toBe(4);
    expect(partial.values).toContainEqual([...REFUNDED_EVENT_TYPES]);
    const tables = (
      partial.text.match(/"orders"\."(orders|order_refunds|order_items|order_events)"/g) ?? []
    ).length;
    expect(tenantPredicates(partial.text)).toBeGreaterThanOrEqual(tables);
    expect(partial.text).toContain('r."refunded" > 0');
    expect(partial.text).toContain('r."refunded" < COALESCE((o."totals"->>\'totalMinor\')::bigint');
    expect(partial.text).toContain("NOT EXISTS");

    const recorded = REFUND_RECORDED_ORDER_IDS_SQL(HOSTILE);
    expect(recorded.text).not.toContain("DROP TABLE");
    expect(recorded.values.every((value) => value === HOSTILE)).toBe(true);
    const recordedTables = (recorded.text.match(/"orders"\."(orders|order_refunds)"/g) ?? [])
      .length;
    expect(tenantPredicates(recorded.text)).toBeGreaterThanOrEqual(recordedTables);
    expect(recorded.text).toContain('r."refunded" > 0');
    // The all-positive set has NO upper bound and ignores events: fully refunded orders are in it too.
    expect(recorded.text).not.toContain("NOT EXISTS");
    expect(recorded.text).not.toContain('"totals"');
  });
});

describe("one total formula", () => {
  it("is not re-spelled in the sales summary (the segment compiler's own test pins the same)", () => {
    expect.hasAssertions();
    const here = fileURLToPath(new URL(".", import.meta.url));
    const sales = readFileSync(join(here, "prisma-sales-summary-query.ts"), "utf8");
    const own = readFileSync(join(here, "order-refund-sql.ts"), "utf8");
    expect(sales).not.toContain("->>'totalMinor'");
    expect(sales).toContain("ORDER_TOTAL_MINOR_SQL");
    expect(sales).toContain("ORDER_REFUNDED_MINOR_SQL");
    // Inside the module the formula is written once; the id queries splice it.
    expect(own.match(/->>'totalMinor'/g)).toHaveLength(1);
  });
});
