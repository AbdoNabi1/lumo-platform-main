import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeCore } from "../composition";
import {
  SHIPMENT_COMMIT_SCHEMA_ITEMS,
  probeShipmentCommitSchema,
  shipmentCommitSchemaHealthCheck,
} from "./shipment-commit-schema";

beforeEach(() => {
  expect.hasAssertions();
});

interface Recorded {
  readonly sql: string;
  readonly values: readonly unknown[];
}

function coreAnswering(answer: () => Promise<readonly { item: string }[]>): {
  core: RuntimeCore;
  calls: Recorded[];
} {
  const calls: Recorded[] = [];
  const $queryRaw = vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => {
    calls.push({ sql: strings.join("?"), values });
    return answer();
  });
  return { core: { prisma: { $queryRaw } } as unknown as RuntimeCore, calls };
}

const ALL = SHIPMENT_COMMIT_SCHEMA_ITEMS.map((item) => ({ item }));

describe("probeShipmentCommitSchema", () => {
  it("lists exactly the eight items the migration creates", () => {
    expect([...SHIPMENT_COMMIT_SCHEMA_ITEMS].sort()).toEqual(
      [
        "check:kind",
        "check:order_shipment",
        "column:fulfillment.fulfillment_orders.dispatched_at",
        "column:fulfillment.fulfillment_orders.manual_carrier_name",
        "column:fulfillment.fulfillment_orders.tracking_url",
        "column:inventory.inventory_adjustments.fulfillment_order_id",
        "column:inventory.inventory_adjustments.order_ref",
        "index:unique",
      ].sort(),
    );
  });

  it("is ready when the catalog returns all eight items", async () => {
    const { core, calls } = coreAnswering(async () => ALL);

    await expect(probeShipmentCommitSchema(core)).resolves.toEqual({ ready: true, missing: [] });
    expect(calls).toHaveLength(1);
  });

  it("is ready regardless of row order or duplicate rows", async () => {
    const { core } = coreAnswering(async () => [...ALL, ...ALL].reverse());

    await expect(probeShipmentCommitSchema(core)).resolves.toEqual({ ready: true, missing: [] });
  });

  it.each(SHIPMENT_COMMIT_SCHEMA_ITEMS)(
    "names %s when it is the only missing item",
    async (gone) => {
      const { core } = coreAnswering(async () => ALL.filter((row) => row.item !== gone));

      await expect(probeShipmentCommitSchema(core)).resolves.toEqual({
        ready: false,
        missing: [gone],
      });
    },
  );

  it("an absent schema lists every item", async () => {
    const { core } = coreAnswering(async () => []);

    const status = await probeShipmentCommitSchema(core);

    expect(status.ready).toBe(false);
    expect([...status.missing].sort()).toEqual([...SHIPMENT_COMMIT_SCHEMA_ITEMS].sort());
    expect(status.error).toBeUndefined();
  });

  it("columns present but the unique index and CHECKs absent (partial schema) is not ready", async () => {
    const { core } = coreAnswering(async () => ALL.filter((row) => row.item.startsWith("column:")));

    await expect(probeShipmentCommitSchema(core)).resolves.toEqual({
      ready: false,
      missing: ["check:kind", "check:order_shipment", "index:unique"],
    });
  });

  it("an item the probe does not know about never makes a schema ready or hides a missing one", async () => {
    const { core } = coreAnswering(async () => [
      ...ALL.filter((row) => row.item !== "index:unique"),
      { item: "index:something-else" },
      { item: "column:inventory.other_table.order_ref" },
    ]);

    await expect(probeShipmentCommitSchema(core)).resolves.toEqual({
      ready: false,
      missing: ["index:unique"],
    });
  });

  it("a probe that throws is NOT rethrown: not ready, with the error text", async () => {
    const { core } = coreAnswering(async () => {
      throw new Error("connection refused");
    });

    await expect(probeShipmentCommitSchema(core)).resolves.toEqual({
      ready: false,
      missing: [],
      error: "connection refused",
    });
  });

  it("a probe that throws a non-Error value is also contained", async () => {
    const { core } = coreAnswering(() => Promise.reject("boom"));

    await expect(probeShipmentCommitSchema(core)).resolves.toEqual({
      ready: false,
      missing: [],
      error: "boom",
    });
  });

  it("a probe that throws synchronously is contained too", async () => {
    const core = {
      prisma: {
        $queryRaw: () => {
          throw new Error("client closed");
        },
      },
    } as unknown as RuntimeCore;

    await expect(probeShipmentCommitSchema(core)).resolves.toEqual({
      ready: false,
      missing: [],
      error: "client closed",
    });
  });

  describe("the statement", () => {
    const statement = async (): Promise<string> => {
      const { core, calls } = coreAnswering(async () => ALL);
      await probeShipmentCommitSchema(core);
      return calls[0]?.sql ?? "";
    };

    it("is catalog-only: information_schema / pg_* and no read of a model table, no bound value", async () => {
      const sql = await statement();
      const { core, calls } = coreAnswering(async () => ALL);
      await probeShipmentCommitSchema(core);

      expect(sql).toContain("information_schema.columns");
      expect(sql).toContain("pg_constraint");
      expect(sql).toContain("pg_index");
      // every FROM/JOIN target is a catalog relation
      const targets = [...sql.matchAll(/\b(?:FROM|JOIN)\s+([A-Za-z_."]+)/gi)].map((m) =>
        (m[1] ?? "").toLowerCase(),
      );
      expect(targets.length).toBeGreaterThan(0);
      for (const target of targets) {
        expect(target.startsWith("information_schema.") || target.startsWith("pg_")).toBe(true);
      }
      expect(sql).not.toMatch(/\b(?:FROM|JOIN)\s+"?(?:fulfillment|inventory)"?\./i);
      expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|ALTER|CREATE|DROP|LOCK)\b/i);
      expect(calls[0]?.values).toEqual([]);
    });

    it("matches exactly the five schema/table/column pairs (Sol 3 #3)", async () => {
      const sql = await statement();

      expect(sql).toMatch(
        /table_schema = 'fulfillment'\s+AND\s+c?\.?table_name = 'fulfillment_orders'\s+AND\s+c?\.?column_name IN \('dispatched_at', 'manual_carrier_name', 'tracking_url'\)/,
      );
      expect(sql).toMatch(
        /table_schema = 'inventory'\s+AND\s+c?\.?table_name = 'inventory_adjustments'\s+AND\s+c?\.?column_name IN \('order_ref', 'fulfillment_order_id'\)/,
      );
    });

    it("qualifies both CHECKs and the index to inventory.inventory_adjustments, validated/ready", async () => {
      const sql = await statement();

      // three catalog branches, each joined to its own relation and namespace
      expect(
        sql.match(/n\.nspname = 'inventory'\s+AND\s+t\.relname = 'inventory_adjustments'/g),
      ).toHaveLength(3);
      for (const needle of [
        "k.conname = 'inventory_adjustments_kind_check'",
        "k.conname = 'inventory_adjustments_order_shipment_check'",
        "k.contype = 'c'",
        "k.convalidated",
        "i.relname = 'inventory_adjustments_order_shipment_once_idx'",
        "x.indisunique",
        "x.indisvalid",
        "x.indisready",
      ]) {
        expect(sql).toContain(needle);
      }
    });

    it("pins the widened kind predicate: all five kinds", async () => {
      const sql = await statement();

      for (const kind of ["receive", "adjust", "transfer_out", "transfer_in", "order_shipment"]) {
        expect(sql).toContain(`strpos(pg_get_constraintdef(k.oid), '''${kind}''') > 0`);
      }
    });

    it("pins the order_shipment predicate: non-null order_ref + fulfillment_order_id and delta < 0", async () => {
      const sql = await statement();

      for (const fragment of [
        "order_ref IS NOT NULL",
        "fulfillment_order_id IS NOT NULL",
        "delta < 0",
        "order_shipment",
      ]) {
        expect(sql).toContain(`strpos(pg_get_constraintdef(k.oid), '${fragment}') > 0`);
      }
    });

    it("pins the unique index: exactly (tenant_id, fulfillment_order_id, item_id) with the kind predicate", async () => {
      const sql = await statement();

      expect(sql).toContain("x.indnatts = 3");
      expect(sql).toContain("x.indnkeyatts = 3");
      expect(sql).toContain("ARRAY['fulfillment_order_id', 'item_id', 'tenant_id']");
      expect(sql).toContain("pg_get_expr(x.indpred, x.indrelid)");
      expect(sql).toContain("= 'kind=''order_shipment'''");
    });
  });
});

describe("shipmentCommitSchemaHealthCheck", () => {
  it("is named inventory-shipment-commit-schema and rejects, naming what is missing", async () => {
    const check = shipmentCommitSchemaHealthCheck({
      ready: false,
      missing: ["index:unique", "check:kind"],
    });

    expect(check.name).toBe("inventory-shipment-commit-schema");
    await expect(check.probe()).rejects.toThrow(/index:unique, check:kind/);
  });

  it("carries the probe error when the probe itself failed", async () => {
    const check = shipmentCommitSchemaHealthCheck({
      ready: false,
      missing: [],
      error: "connection refused",
    });

    await expect(check.probe()).rejects.toThrow(/connection refused/);
  });
});
