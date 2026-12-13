import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Database } from "@platform/db";
import { createTestPrismaClient } from "@platform/db/testing";
import {
  classifyFulfilment,
  computeOrderQuantities,
  deriveAggregateStatus,
  type QuantityFulfilment,
  type QuantityItem,
  type QuantityOrderLine,
} from "../domain/fulfillment-quantities";

/**
 * Wave 3b-1b-2 / T1-D — the owner's ONE-result SQL (`docs/ops/w3b1b2-owner-counts.sql`) against the TypeScript
 * accounting module (`fulfillment-quantities.ts`) on REAL PostgreSQL. HONESTLY GATED on `DATABASE_URL_TEST` (CI's
 * disposable Postgres, never Supabase). The statement runs as the connection's superuser, exactly like the owner
 * in the SQL Editor, against the tenant substituted for `tenant-local`.
 *
 * Two proofs: (1) every counter of the row equals what the TypeScript module computes from the SAME seeded data
 * (the guard against the SQL drifting from the TS), over the whole mixed fixture AND each case alone; (2) each
 * case alone pins the counters the SQL must show (so a parity of two wrong answers cannot pass).
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];
const SQL_FILE = fileURLToPath(
  new URL("../../../../docs/ops/w3b1b2-owner-counts.sql", import.meta.url),
);
const TENANT_LINE = "WITH params AS (SELECT 'tenant-local'::text AS tenant_id),";

interface LineSpec {
  readonly product: number;
  readonly quantity: number;
  readonly variant?: number;
}
/** `quantity` is RAW JSON text (`3.0`, `"3"`, `2147483648`) so the stored JSON can be exactly what old code wrote. */
interface ItemSpec {
  readonly product: number;
  readonly quantity: string;
  /** index into the order's lines; absent = a ref-less legacy item */
  readonly line?: number;
  readonly variant?: number;
  /** a ref that names no line of the order */
  readonly ghostRef?: true;
}
interface FulfilmentSpec {
  readonly status: string;
  readonly items?: readonly ItemSpec[];
  /** raw JSON for the `items` column when it must not be an array */
  readonly rawItems?: string;
  readonly dispatched?: true;
  readonly delivered?: true;
  readonly tracking?: string;
}
interface OrderSpec {
  readonly name: string;
  readonly lines: readonly LineSpec[];
  readonly fulfilments: readonly FulfilmentSpec[];
  /** the order row does not exist (the fulfilment points at nothing) */
  readonly noOrderRow?: true;
  readonly expect: Readonly<Record<string, number | boolean>>;
}

const q = (n: number) => String(n);
const shipped = (items: readonly ItemSpec[], status = "shipment_dispatched"): FulfilmentSpec => ({
  status,
  items,
  dispatched: true,
});

const CASES: readonly OrderSpec[] = [
  {
    name: "clean: 2 of 5 shipped + 3 allocated",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [
      shipped([{ product: 1, line: 0, quantity: q(2) }]),
      { status: "created", items: [{ product: 1, line: 0, quantity: q(3) }] },
    ],
    expect: {
      fulfilments: 2,
      consuming_fulfilments: 2,
      orders_with_several_consuming: 1,
      partial_status_orders: 1,
      orders_not_exact: 0,
      accounting_ok: true,
    },
  },
  {
    name: "clean: fully delivered (exact, not partial)",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [shipped([{ product: 1, line: 0, quantity: q(5) }], "delivered")],
    expect: { partial_status_orders: 0, orders_not_exact: 0, accounting_ok: true },
  },
  {
    name: "clean: failed work is allocated, in progress, not partial",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [{ status: "failed", items: [{ product: 1, line: 0, quantity: q(5) }] }],
    expect: { failed_fulfilments: 1, partial_status_orders: 0, accounting_ok: true },
  },
  {
    name: "over-shipped 6 of 5 reads partially fulfilled (anomaly), not complete",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [shipped([{ product: 1, line: 0, quantity: q(6) }])],
    expect: {
      over_allocated_lines: 1,
      over_shipped_lines: 1,
      over_allocated_orders: 1,
      partial_status_orders: 1,
      orders_not_exact: 1,
      accounting_ok: false,
    },
  },
  {
    name: "duplicate full-shipped data: one fulfilment lists the line twice (3 + 2 of 5)",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [
      shipped([
        { product: 1, line: 0, quantity: q(3) },
        { product: 1, line: 0, quantity: q(2) },
      ]),
    ],
    expect: {
      duplicate_line_entries: 1,
      partial_status_orders: 1,
      orders_not_exact: 1,
      accounting_ok: false,
    },
  },
  {
    name: "quantity 2147483648 (beyond int4) is a valid quantity, not a crash: over-allocation row",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [shipped([{ product: 1, line: 0, quantity: "2147483648" }])],
    expect: {
      over_allocated_lines: 1,
      over_shipped_lines: 1,
      bad_quantity_items: 0,
      partial_status_orders: 1,
      accounting_ok: false,
    },
  },
  {
    name: "numeric 3.0 counts as 3",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [{ status: "created", items: [{ product: 1, line: 0, quantity: "3.0" }] }],
    expect: {
      bad_quantity_items: 0,
      over_allocated_lines: 0,
      orders_not_exact: 0,
      accounting_ok: true,
    },
  },
  {
    name: 'the JSON string "3" is INVALID, counted and never subtracted',
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [{ status: "created", items: [{ product: 1, line: 0, quantity: '"3"' }] }],
    expect: { bad_quantity_items: 1, orders_not_exact: 1, accounting_ok: false },
  },
  {
    name: "zero, negative, fractional, beyond-safe and non-number quantities are invalid (counted, no cast failure)",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [
      {
        status: "created",
        items: [
          { product: 1, line: 0, quantity: "0" },
          { product: 1, line: 0, quantity: "-1" },
          { product: 1, line: 0, quantity: "2.5" },
          { product: 1, line: 0, quantity: "1e20" },
          { product: 1, line: 0, quantity: "9007199254740992" },
          { product: 1, line: 0, quantity: "null" },
          { product: 1, line: 0, quantity: "true" },
        ],
      },
    ],
    expect: { bad_quantity_items: 7, over_allocated_lines: 0, accounting_ok: false },
  },
  {
    name: "ambiguous ref-less legacy shipment (two lines of the product)",
    lines: [
      { product: 1, quantity: 3, variant: 1 },
      { product: 1, quantity: 2, variant: 2 },
    ],
    fulfilments: [shipped([{ product: 1, quantity: q(5) }])],
    expect: {
      refless_items: 1,
      refless_resolved_items: 0,
      ambiguous_items: 1,
      blocked_orders: 1,
      partial_status_orders: 1,
      accounting_ok: false,
    },
  },
  {
    name: "orphan: a stored ref that names no line of the order",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [{ status: "created", items: [{ product: 1, quantity: q(1), ghostRef: true }] }],
    expect: { orphan_items: 1, blocked_orders: 1, accounting_ok: false },
  },
  {
    name: "mismatch: the stored ref belongs to a line of ANOTHER product",
    lines: [
      { product: 1, quantity: 5 },
      { product: 2, quantity: 4 },
    ],
    fulfilments: [{ status: "created", items: [{ product: 2, line: 0, quantity: q(1) }] }],
    expect: { mismatched_items: 1, blocked_orders: 1, accounting_ok: false },
  },
  {
    name: "mismatch: the stored variant disagrees with the line's",
    lines: [{ product: 1, quantity: 5, variant: 1 }],
    fulfilments: [
      { status: "created", items: [{ product: 1, line: 0, variant: 2, quantity: q(1) }] },
    ],
    expect: { mismatched_items: 1, blocked_orders: 1, accounting_ok: false },
  },
  {
    name: "unknown status string allocates conservatively and is counted",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [{ status: "future_status", items: [{ product: 1, line: 0, quantity: q(2) }] }],
    expect: { unknown_status_fulfilments: 1, partial_status_orders: 0, accounting_ok: false },
  },
  {
    name: "dispatch marker on a cancelled fulfilment: marker wins (shipped) and is an anomaly",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [shipped([{ product: 1, line: 0, quantity: q(2) }], "cancelled")],
    expect: { dispatch_marker_anomalies: 1, partial_status_orders: 1, accounting_ok: false },
  },
  {
    name: "legacy closed WITH tracking ships, fully: fulfilled, not partial",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [
      { status: "closed", tracking: "T-1", items: [{ product: 1, line: 0, quantity: q(5) }] },
    ],
    expect: { partial_status_orders: 0, closed_after_delivery_fulfilments: 0, accounting_ok: true },
  },
  {
    name: "legacy closed after delivery counts as shipped (delivered_at only)",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [
      { status: "closed", delivered: true, items: [{ product: 1, line: 0, quantity: q(2) }] },
    ],
    expect: { closed_after_delivery_fulfilments: 1, partial_status_orders: 1, accounting_ok: true },
  },
  {
    name: "closed without evidence and cancelled fulfilments release: their junk items are ignored",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [
      { status: "closed", items: [{ product: 9, quantity: '"x"' }] },
      { status: "cancelled", items: [{ product: 1, quantity: q(0), ghostRef: true }] },
    ],
    expect: {
      consuming_fulfilments: 0,
      orphan_items: 0,
      bad_quantity_items: 0,
      partial_status_orders: 0,
      accounting_ok: true,
    },
  },
  {
    name: "a fulfilment whose order does not exist",
    lines: [],
    noOrderRow: true,
    fulfilments: [{ status: "created", items: [{ product: 1, quantity: q(1) }] }],
    expect: { fulfilments_without_order: 1, orphan_items: 1, accounting_ok: false },
  },
  {
    name: "ref-less item with a unique product resolves (read-only, no rewrite)",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [{ status: "created", items: [{ product: 1, quantity: q(3) }] }],
    expect: {
      refless_items: 1,
      refless_resolved_items: 1,
      orders_not_exact: 0,
      accounting_ok: true,
    },
  },
  {
    name: "ref-less item WITH a variant resolves among two lines of the product",
    lines: [
      { product: 1, quantity: 3, variant: 1 },
      { product: 1, quantity: 2, variant: 2 },
    ],
    fulfilments: [{ status: "created", items: [{ product: 1, variant: 2, quantity: q(2) }] }],
    expect: {
      refless_items: 1,
      refless_resolved_items: 1,
      ambiguous_items: 0,
      accounting_ok: true,
    },
  },
  {
    name: "items that are not an array are empty, not a crash",
    lines: [{ product: 1, quantity: 5 }],
    fulfilments: [{ status: "created", rawItems: "{}" }],
    expect: { consuming_fulfilments: 1, refless_items: 0, accounting_ok: true },
  },
];

describe.runIf(Boolean(databaseUrl))(
  "owner counts SQL vs the TypeScript accounting (integration)",
  () => {
    let prisma: Database;
    const sql = readFileSync(SQL_FILE, "utf8").replace(/\r\n/g, "\n");

    beforeAll(() => {
      prisma = createTestPrismaClient(databaseUrl);
    });
    afterAll(async () => {
      await prisma.$disconnect();
    });
    beforeEach(() => {
      expect.hasAssertions();
    });

    interface SeededFulfilment {
      readonly spec: FulfilmentSpec;
      readonly id: string;
    }
    interface Seeded {
      readonly spec: OrderSpec;
      readonly orderId: string;
      readonly lineIds: readonly string[];
      readonly lines: readonly QuantityOrderLine[];
      readonly fulfilments: readonly SeededFulfilment[];
      readonly itemsJson: readonly string[];
    }

    const productRef = (run: string, n: number) => `product-${run}-${n}`;
    const variantRef = (run: string, n: number) => `variant-${run}-${n}`;

    async function seedOrder(tenantId: string, run: string, spec: OrderSpec): Promise<Seeded> {
      const orderId = crypto.randomUUID();
      if (spec.noOrderRow !== true) {
        await prisma.order.create({
          data: {
            id: orderId,
            tenantId,
            orderNumber: `OC-${orderId.slice(0, 8)}`,
            customerRef: "customer-itest",
            currency: "EGP",
          },
        });
      }
      const lineIds: string[] = [];
      const lines: QuantityOrderLine[] = [];
      for (const line of spec.lines) {
        const id = crypto.randomUUID();
        lineIds.push(id);
        const variant = line.variant === undefined ? null : variantRef(run, line.variant);
        await prisma.orderItem.create({
          data: {
            id,
            tenantId,
            orderId,
            productRef: productRef(run, line.product),
            name: "Item",
            unitPriceAmountMinor: 1000,
            quantity: line.quantity,
            variantRef: variant,
          },
        });
        lines.push({
          orderItemRef: id,
          productRef: productRef(run, line.product),
          variantRef: variant,
          quantity: line.quantity,
        });
      }
      const fulfilments: SeededFulfilment[] = [];
      const itemsJson: string[] = [];
      for (const f of spec.fulfilments) {
        const id = crypto.randomUUID();
        const json =
          f.rawItems ??
          `[${(f.items ?? [])
            .map((item) => {
              const parts = [`"productRef":${JSON.stringify(productRef(run, item.product))}`];
              if (item.ghostRef === true) parts.push(`"orderItemRef":"${crypto.randomUUID()}"`);
              else if (item.line !== undefined) {
                parts.push(`"orderItemRef":${JSON.stringify(lineIds[item.line])}`);
              }
              if (item.variant !== undefined) {
                parts.push(`"variantRef":${JSON.stringify(variantRef(run, item.variant))}`);
              }
              parts.push(`"quantity":${item.quantity}`);
              return `{${parts.join(",")}}`;
            })
            .join(",")}]`;
        await prisma.$executeRawUnsafe(
          `INSERT INTO fulfillment.fulfillment_orders
           (id, tenant_id, order_ref, items, status, tracking_number, delivered_at, dispatched_at, updated_at)
         VALUES ($1::uuid, $2, $3, $4::jsonb, $5, $6, $7::timestamp, $8::timestamp, now())`,
          id,
          tenantId,
          orderId,
          json,
          f.status,
          f.tracking ?? null,
          f.delivered === true ? "2026-12-01T10:00:00.000Z" : null,
          f.dispatched === true ? "2026-12-01T10:00:00.000Z" : null,
        );
        fulfilments.push({ spec: f, id });
        itemsJson.push(json);
      }
      return { spec, orderId, lineIds, lines, fulfilments, itemsJson };
    }

    /** The TypeScript module's view of the seeded data: the same JSON, the same statuses, the same markers. */
    function quantityFulfilments(seeded: Seeded): QuantityFulfilment[] {
      const MARKER = new Date("2026-12-01T10:00:00.000Z");
      return seeded.fulfilments.map(({ spec, id }, index) => {
        const parsed: unknown = JSON.parse(seeded.itemsJson[index] ?? "[]");
        const items = (Array.isArray(parsed) ? parsed : []) as Record<string, unknown>[];
        return {
          id,
          status: spec.status,
          items: items.map((item): QuantityItem => ({
            productRef: String(item["productRef"]),
            quantity: item["quantity"] as number,
            ...(typeof item["orderItemRef"] === "string"
              ? { orderItemRef: item["orderItemRef"] }
              : {}),
            ...(typeof item["variantRef"] === "string" ? { variantRef: item["variantRef"] } : {}),
          })),
          dispatchedAt: spec.dispatched === true ? MARKER : undefined,
          deliveredAt: spec.delivered === true ? MARKER : undefined,
          trackingNumber: spec.tracking,
        };
      });
    }

    /** Every SQL counter, recomputed by the TypeScript module from the SAME seeded orders. */
    function tally(
      all: readonly Seeded[],
      otherTenantFulfilments: number,
    ): Record<string, number | boolean> {
      const t = {
        fulfilments: 0,
        consuming_fulfilments: 0,
        orders_with_fulfilments: 0,
        refless_items: 0,
        refless_resolved_items: 0,
        ambiguous_items: 0,
        orphan_items: 0,
        mismatched_items: 0,
        duplicate_line_entries: 0,
        over_allocated_lines: 0,
        over_shipped_lines: 0,
        over_allocated_orders: 0,
        orders_with_several_fulfilments: 0,
        orders_with_several_consuming: 0,
        blocked_orders: 0,
        orders_not_exact: 0,
        partial_status_orders: 0,
        unknown_status_fulfilments: 0,
        dispatch_marker_anomalies: 0,
        bad_quantity_items: 0,
        fulfilments_without_order: 0,
        failed_fulfilments: 0,
        closed_after_delivery_fulfilments: 0,
        other_tenant_fulfilments: otherTenantFulfilments,
      };
      for (const seeded of all) {
        const fulfilments = quantityFulfilments(seeded);
        if (fulfilments.length === 0) continue;
        const accounting = computeOrderQuantities(seeded.lines, fulfilments);
        const count = (code: string) => accounting.warnings.filter((w) => w.code === code).length;
        t.fulfilments += fulfilments.length;
        t.consuming_fulfilments += accounting.consumingIds.length;
        t.orders_with_fulfilments += 1;
        for (const f of fulfilments) {
          if (classifyFulfilment(f).class === "released") continue;
          t.refless_items += f.items.filter(
            (item) => (item.orderItemRef?.trim() ?? "") === "",
          ).length;
        }
        const reflessUnresolved = accounting.warnings.filter(
          (w) =>
            (w.code === "LEGACY_ITEM_AMBIGUOUS" || w.code === "LEGACY_ITEM_ORPHAN") &&
            w.orderItemRef === undefined,
        ).length;
        t.refless_resolved_items +=
          fulfilments
            .filter((f) => classifyFulfilment(f).class !== "released")
            .flatMap((f) => f.items)
            .filter((item) => (item.orderItemRef?.trim() ?? "") === "").length - reflessUnresolved;
        t.ambiguous_items += count("LEGACY_ITEM_AMBIGUOUS");
        t.orphan_items += count("LEGACY_ITEM_ORPHAN");
        t.mismatched_items += count("ITEM_REF_MISMATCH");
        t.duplicate_line_entries += count("DUPLICATE_LINE_ENTRIES");
        t.over_allocated_lines += count("OVER_ALLOCATED");
        t.over_shipped_lines += count("OVER_SHIPPED");
        if (count("OVER_ALLOCATED") > 0) t.over_allocated_orders += 1;
        if (fulfilments.length > 1) t.orders_with_several_fulfilments += 1;
        if (accounting.consumingIds.length > 1) t.orders_with_several_consuming += 1;
        if (accounting.blockedProductRefs.length > 0) t.blocked_orders += 1;
        if (!accounting.exact) t.orders_not_exact += 1;
        if (deriveAggregateStatus(accounting) === "partially_fulfilled")
          t.partial_status_orders += 1;
        t.unknown_status_fulfilments += count("UNKNOWN_FULFILMENT_STATUS");
        t.dispatch_marker_anomalies += count("DISPATCH_MARKER_ON_NONSHIPPED_STATUS");
        t.bad_quantity_items += count("INVALID_ITEM_QUANTITY");
        if (seeded.spec.noOrderRow === true) t.fulfilments_without_order += fulfilments.length;
        t.failed_fulfilments += fulfilments.filter((f) => f.status === "failed").length;
        t.closed_after_delivery_fulfilments += fulfilments.filter(
          (f) => f.status === "closed" && f.deliveredAt !== undefined,
        ).length;
      }
      const gating =
        t.ambiguous_items +
        t.orphan_items +
        t.mismatched_items +
        t.duplicate_line_entries +
        t.over_allocated_lines +
        t.over_shipped_lines +
        t.unknown_status_fulfilments +
        t.dispatch_marker_anomalies +
        t.bad_quantity_items +
        t.fulfilments_without_order;
      return { ...t, accounting_ok: gating === 0 };
    }

    async function runSql(tenantId: string): Promise<Record<string, number | boolean>> {
      expect(sql).toContain(TENANT_LINE);
      const statement = sql.replace(
        TENANT_LINE,
        `WITH params AS (SELECT '${tenantId}'::text AS tenant_id),`,
      );
      const rows = await prisma.$queryRawUnsafe<Record<string, unknown>[]>(statement);
      expect(rows).toHaveLength(1);
      const row = rows[0] ?? {};
      return Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key,
          typeof value === "boolean" ? value : Number(value),
        ]),
      );
    }

    /** `other_tenant_fulfilments` covers every other tenant in the shared test database: compared as a bound. */
    const withoutOtherTenants = (row: Record<string, number | boolean>) => {
      const { other_tenant_fulfilments: _ignored, ...rest } = row;
      return rest;
    };

    let counter = 0;
    async function seedTenant(
      cases: readonly OrderSpec[],
      withOtherTenant = false,
    ): Promise<{
      readonly tenantId: string;
      readonly seeded: readonly Seeded[];
      readonly other: number;
    }> {
      const run = `${Date.now().toString(36)}${(counter += 1)}`;
      const tenantId = `tenant-itest-owner-${run}`;
      const seeded: Seeded[] = [];
      for (const spec of cases) seeded.push(await seedOrder(tenantId, run, spec));
      let other = 0;
      if (withOtherTenant) {
        // Another tenant's fulfilments are counted as context only and never touch this tenant's counters.
        const otherTenant = `tenant-itest-owner-other-${run}`;
        await seedOrder(otherTenant, run, {
          name: "other tenant",
          lines: [{ product: 1, quantity: 1 }],
          fulfilments: [
            shipped([{ product: 1, line: 0, quantity: q(9) }]),
            { status: "future_status" },
          ],
          expect: {},
        });
        other = 2;
      }
      return { tenantId, seeded, other };
    }

    it("the statement is ONE statement returning ONE row", async () => {
      const { tenantId } = await seedTenant([]);
      const row = await runSql(tenantId);
      expect(row["fulfilments"]).toBe(0);
      expect(row["accounting_ok"]).toBe(true);
      const code = sql
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n");
      expect(code.trim().endsWith(";")).toBe(true);
      expect(code.split(";")).toHaveLength(2);
    });

    it("parity: every counter of the row equals the TypeScript accounting over the whole mixed fixture (and no column is uncovered)", async () => {
      const { tenantId, seeded, other } = await seedTenant(CASES, true);

      const row = await runSql(tenantId);
      const expected = tally(seeded, other);

      expect(Object.keys(row).sort()).toEqual(Object.keys(expected).sort());
      expect(withoutOtherTenants(row)).toEqual(withoutOtherTenants(expected));
      expect(row["accounting_ok"]).toBe(false);
      // The statement counts EVERY other tenant in the database (context only): at least the two seeded here.
      expect(row["other_tenant_fulfilments"]).toBeGreaterThanOrEqual(other);
    });

    it.each(CASES.map((spec) => [spec.name, spec] as const))(
      "case alone: %s — SQL pins its counters and equals the TypeScript accounting",
      async (_name, spec) => {
        const { tenantId, seeded, other } = await seedTenant([spec], true);

        const row = await runSql(tenantId);

        expect(row).toMatchObject(spec.expect);
        expect(withoutOtherTenants(row)).toEqual(withoutOtherTenants(tally(seeded, other)));
        expect(row["other_tenant_fulfilments"]).toBeGreaterThanOrEqual(other);
      },
    );

    it("is tenant-scoped: another tenant's data never changes this tenant's row", async () => {
      const alone = await seedTenant([CASES[0] as OrderSpec]);
      const withNoise = await seedTenant([CASES[0] as OrderSpec], true);

      const a = await runSql(alone.tenantId);
      const b = await runSql(withNoise.tenantId);

      expect({ ...b, other_tenant_fulfilments: 0 }).toEqual({ ...a, other_tenant_fulfilments: 0 });
      expect(b["other_tenant_fulfilments"]).toBeGreaterThanOrEqual(2);
    });
  },
);
