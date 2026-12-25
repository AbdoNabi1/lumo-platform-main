import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeCore } from "../composition";
import {
  SHIPMENT_COMMIT_SCHEMA_ITEMS,
  KIND_CHECK_FIVE_KINDS,
  KIND_CHECK_SEVEN_KINDS,
  KIND_CHECK_SIX_KINDS,
  SUPPORTED_KIND_CHECK_DEFINITIONS,
  SUPPORTED_ORDER_SHIPMENT_CHECK_DEFINITIONS,
  isSupportedCheckDefinition,
  normalizeCheckDefinition,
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

interface Row {
  readonly item: string;
  readonly definition?: string | null;
}

function coreAnswering(answer: () => Promise<readonly Row[]>): {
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

// The Postgres-deparsed text of the two CHECKs of migration 20261213000000_inventory_order_shipment
// (what `pg_get_constraintdef` returns for the statements in that file).
const MIGRATION_KIND_CHECK =
  "CHECK ((kind = ANY (ARRAY['receive'::text, 'adjust'::text, 'transfer_out'::text, 'transfer_in'::text, 'order_shipment'::text])))";
const MIGRATION_SHIPMENT_CHECK =
  "CHECK (((kind <> 'order_shipment'::text) OR ((order_ref IS NOT NULL) AND (fulfillment_order_id IS NOT NULL) AND (delta < 0))))";

const DEFINITIONS: Readonly<Record<string, string>> = {
  "check:kind": MIGRATION_KIND_CHECK,
  "check:order_shipment": MIGRATION_SHIPMENT_CHECK,
};
const ALL: readonly Row[] = SHIPMENT_COMMIT_SCHEMA_ITEMS.map((item) => ({
  item,
  definition: DEFINITIONS[item] ?? null,
}));

/** The full migrated catalog answer, with one CHECK's definition replaced. */
function withDefinition(item: "check:kind" | "check:order_shipment", definition: string | null) {
  return ALL.map((row) => (row.item === item ? { item, definition } : row));
}

describe("six-kind bridge (3b-1b-3 T1a)", () => {
  const six =
    "CHECK ((kind = ANY (ARRAY['receive'::text, 'adjust'::text, 'transfer_out'::text, 'transfer_in'::text, 'order_shipment'::text, 'order_return'::text])))";
  const verdict = async (definition: string | null) => {
    const { core } = coreAnswering(async () => withDefinition("check:kind", definition));
    return probeShipmentCommitSchema(core);
  };
  // What Postgres will print for `kind IN (...six..., 'order_refund')`, the CHECK of wave 3b-2b-2.
  const seven = six.replace("'order_return'::text]", "'order_return'::text, 'order_refund'::text]");
  it("SUPPORTED_KIND_CHECK_DEFINITIONS is exactly [five, six, seven kinds], in that order", () => {
    expect(KIND_CHECK_FIVE_KINDS).toBe(MIGRATION_KIND_CHECK);
    expect(KIND_CHECK_SIX_KINDS).toBe(six);
    expect(KIND_CHECK_SEVEN_KINDS).toBe(seven);
    expect(SUPPORTED_KIND_CHECK_DEFINITIONS).toEqual([MIGRATION_KIND_CHECK, six, seven]);
  });
  it("the seven-kind CHECK that adds order_refund is ready before its migration exists", async () => {
    await expect(verdict(seven)).resolves.toEqual({ ready: true, missing: [] });
  });
  it.each([
    [
      "an eighth kind",
      seven.replace("'order_refund'::text]", "'order_refund'::text, 'other'::text]"),
    ],
    [
      "order_refund before order_return",
      seven.replace(
        "'order_return'::text, 'order_refund'::text",
        "'order_refund'::text, 'order_return'::text",
      ),
    ],
    [
      "seven kinds AND an exclusion",
      seven
        .replace("CHECK ((kind", "CHECK (((kind")
        .replace("])))", "]))) AND (kind <> 'order_shipment'::text))"),
    ],
  ])("seven-kind family: %s is NOT ready", async (_name, definition) => {
    await expect(verdict(definition)).resolves.toEqual({ ready: false, missing: ["check:kind"] });
  });
  it("the six-kind CHECK of migration 20261214000000 is ready", async () => {
    await expect(verdict(six)).resolves.toEqual({ ready: true, missing: [] });
  });
  it("the five-kind CHECK stays ready", async () => {
    await expect(verdict(MIGRATION_KIND_CHECK)).resolves.toEqual({ ready: true, missing: [] });
  });
  it("harmless whitespace differences of the six-kind CHECK stay ready", async () => {
    await expect(
      verdict(six.replace("(ARRAY[", "( ARRAY[").replace("])))", "] ) ) )")),
    ).resolves.toEqual({ ready: true, missing: [] });
  });
  it.each([
    [
      "order_return before order_shipment",
      six.replace(
        "'order_shipment'::text, 'order_return'::text",
        "'order_return'::text, 'order_shipment'::text",
      ),
    ],
    [
      "a seventh kind appended",
      six.replace("'order_return'::text]", "'order_return'::text, 'other'::text]"),
    ],
    ["order_shipment removed", six.replace("'order_shipment'::text, ", "")],
    ["wrong cast", six.replace("'order_return'::text", "'order_return'::varchar")],
    [
      "six kinds AND an exclusion",
      six
        .replace("CHECK ((kind", "CHECK (((kind")
        .replace("])))", "]))) AND (kind <> 'order_return'::text))"),
    ],
    [
      "six kinds OR a disjunct",
      six
        .replace("CHECK ((kind", "CHECK (((kind")
        .replace("])))", "]))) OR (kind = 'other'::text))"),
    ],
  ])("six-kind family: %s is NOT ready", async (_name, definition) => {
    await expect(verdict(definition)).resolves.toEqual({ ready: false, missing: ["check:kind"] });
  });
  it("a six-kind kind CHECK with a WEAKENED order_shipment CHECK is NOT ready", async () => {
    const rows = withDefinition("check:kind", six).map((row) =>
      row.item === "check:order_shipment"
        ? { ...row, definition: MIGRATION_SHIPMENT_CHECK.replace(" AND ", " OR ") }
        : row,
    );
    const { core } = coreAnswering(async () => rows);
    await expect(probeShipmentCommitSchema(core)).resolves.toEqual({
      ready: false,
      missing: ["check:order_shipment"],
    });
  });
  it("a six-kind row without definition is not ready", async () => {
    await expect(verdict(null)).resolves.toEqual({ ready: false, missing: ["check:kind"] });
  });
  it("of the return and refund objects the probe names only the two columns the client reads", async () => {
    const { core, calls } = coreAnswering(async () => ALL);
    await probeShipmentCommitSchema(core);
    const sql = calls[0]?.sql ?? "";
    expect(sql.match(/return_request_id/g)).toHaveLength(1);
    expect(sql.match(/refund_request_id/g)).toHaveLength(1);
    expect(sql).not.toMatch(/order_return|order_refund|order_ledger|returns\./);
    expect(sql.match(/c\.table_name = 'inventory_adjustments'/g)).toHaveLength(1);
    expect(sql.match(/t\.relname = 'inventory_adjustments'/g)).toHaveLength(3);
  });
  it("isSupportedCheckDefinition accepts both kind forms and ignores non-CHECK items", () => {
    expect(isSupportedCheckDefinition("check:kind", six)).toBe(true);
    expect(isSupportedCheckDefinition("check:kind", MIGRATION_KIND_CHECK)).toBe(true);
    expect(isSupportedCheckDefinition("index:unique", null)).toBe(true);
  });
});

describe("probeShipmentCommitSchema", () => {
  it("lists exactly the ten items the migrations create (the shipment eight + the return and refund columns)", () => {
    expect(SHIPMENT_COMMIT_SCHEMA_ITEMS).toHaveLength(10);
    expect([...SHIPMENT_COMMIT_SCHEMA_ITEMS].sort()).toEqual(
      [
        "check:kind",
        "check:order_shipment",
        "column:fulfillment.fulfillment_orders.dispatched_at",
        "column:fulfillment.fulfillment_orders.manual_carrier_name",
        "column:fulfillment.fulfillment_orders.tracking_url",
        "column:inventory.inventory_adjustments.fulfillment_order_id",
        "column:inventory.inventory_adjustments.order_ref",
        "column:inventory.inventory_adjustments.return_request_id",
        "column:inventory.inventory_adjustments.refund_request_id",
        "index:unique",
      ].sort(),
    );
  });

  it("is ready when the catalog returns all ten items", async () => {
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

  describe("CHECK predicates are judged on the COMPLETE deparsed expression (Sol T3-A finding 1)", () => {
    const verdict = async (rows: readonly Row[]) => {
      const { core } = coreAnswering(async () => rows);
      return probeShipmentCommitSchema(core);
    };

    it("the migration's own two CHECK definitions are ready", async () => {
      await expect(verdict(withDefinition("check:kind", MIGRATION_KIND_CHECK))).resolves.toEqual({
        ready: true,
        missing: [],
      });
      expect(SUPPORTED_KIND_CHECK_DEFINITIONS).toContain(MIGRATION_KIND_CHECK);
      expect(SUPPORTED_ORDER_SHIPMENT_CHECK_DEFINITIONS).toContain(MIGRATION_SHIPMENT_CHECK);
    });

    it("harmless whitespace differences (newlines, indentation) stay ready", async () => {
      const pretty = MIGRATION_SHIPMENT_CHECK.replace(" OR ", "\n    OR ").replace(
        " AND (fulfillment",
        "\n      AND (fulfillment",
      );
      const spaced = MIGRATION_KIND_CHECK.replace("(ARRAY[", "( ARRAY[").replace("])))", "] ) ) )");

      await expect(verdict(withDefinition("check:order_shipment", pretty))).resolves.toEqual({
        ready: true,
        missing: [],
      });
      await expect(verdict(withDefinition("check:kind", spaced))).resolves.toEqual({
        ready: true,
        missing: [],
      });
    });

    it("a WEAKENED shipment CHECK (OR inside the consequence) is NOT ready", async () => {
      const weakened =
        "CHECK (((kind <> 'order_shipment'::text) OR ((order_ref IS NOT NULL) OR (fulfillment_order_id IS NOT NULL) OR (delta < 0))))";
      // every fragment the old strpos probe looked for is still present
      for (const fragment of [
        "order_shipment",
        "order_ref IS NOT NULL",
        "fulfillment_order_id IS NOT NULL",
        "delta < 0",
      ]) {
        expect(weakened).toContain(fragment);
      }

      await expect(verdict(withDefinition("check:order_shipment", weakened))).resolves.toEqual({
        ready: false,
        missing: ["check:order_shipment"],
      });
    });

    it("a kind CHECK that EXCLUDES order_shipment is NOT ready", async () => {
      const excluding =
        "CHECK (((kind = ANY (ARRAY['receive'::text, 'adjust'::text, 'transfer_out'::text, 'transfer_in'::text, 'order_shipment'::text])) AND (kind <> 'order_shipment'::text)))";
      for (const kind of ["receive", "adjust", "transfer_out", "transfer_in", "order_shipment"]) {
        expect(excluding).toContain(`'${kind}'`);
      }

      await expect(verdict(withDefinition("check:kind", excluding))).resolves.toEqual({
        ready: false,
        missing: ["check:kind"],
      });
    });

    it.each([
      [
        "the pre-migration four-kind CHECK",
        "CHECK ((kind = ANY (ARRAY['receive'::text, 'adjust'::text, 'transfer_out'::text, 'transfer_in'::text])))",
      ],
      [
        "a kind CHECK missing a kind",
        "CHECK ((kind = ANY (ARRAY['receive'::text, 'adjust'::text, 'order_shipment'::text])))",
      ],
      [
        "a kind CHECK with an extra kind",
        MIGRATION_KIND_CHECK.replace(
          "'order_shipment'::text]",
          "'order_shipment'::text, 'other'::text]",
        ),
      ],
      [
        "a kind CHECK with an OR disjunct",
        "CHECK (((kind = ANY (ARRAY['receive'::text, 'order_shipment'::text])) OR (kind <> 'adjust'::text)))",
      ],
    ])("kind: %s is NOT ready", async (_name, definition) => {
      await expect(verdict(withDefinition("check:kind", definition))).resolves.toEqual({
        ready: false,
        missing: ["check:kind"],
      });
    });

    it.each([
      ["delta > 0 instead of < 0", MIGRATION_SHIPMENT_CHECK.replace("delta < 0", "delta > 0")],
      [
        "no delta condition",
        "CHECK (((kind <> 'order_shipment'::text) OR ((order_ref IS NOT NULL) AND (fulfillment_order_id IS NOT NULL))))",
      ],
      [
        "no fulfilment reference",
        "CHECK (((kind <> 'order_shipment'::text) OR ((order_ref IS NOT NULL) AND (delta < 0))))",
      ],
      ["AND at the top instead of OR", MIGRATION_SHIPMENT_CHECK.replace(" OR ", " AND ")],
      [
        "an extra disjunct",
        MIGRATION_SHIPMENT_CHECK.replace("(delta < 0))))", "(delta < 0))) OR (delta > 5))"),
      ],
      [
        "a different kind literal",
        MIGRATION_SHIPMENT_CHECK.replace("<> 'order_shipment'", "<> 'receive'"),
      ],
      ["an unrelated CHECK", "CHECK ((delta <> 0))"],
    ])("order_shipment: %s is NOT ready", async (_name, definition) => {
      await expect(verdict(withDefinition("check:order_shipment", definition))).resolves.toEqual({
        ready: false,
        missing: ["check:order_shipment"],
      });
    });

    it("a CHECK row that carries no definition (NULL / absent) is NOT ready", async () => {
      await expect(verdict(withDefinition("check:kind", null))).resolves.toMatchObject({
        ready: false,
        missing: ["check:kind"],
      });
      await expect(
        verdict(ALL.map((row) => (row.item === "check:order_shipment" ? { item: row.item } : row))),
      ).resolves.toMatchObject({ ready: false, missing: ["check:order_shipment"] });
    });

    it("both weakened at once name both", async () => {
      const rows = ALL.map((row) =>
        row.item.startsWith("check:") ? { item: row.item, definition: "CHECK (true)" } : row,
      );

      await expect(verdict(rows)).resolves.toEqual({
        ready: false,
        missing: ["check:kind", "check:order_shipment"],
      });
    });

    it("isSupportedCheckDefinition leaves non-CHECK items alone and normalises only whitespace", () => {
      expect(isSupportedCheckDefinition("index:unique", null)).toBe(true);
      expect(isSupportedCheckDefinition("check:kind", undefined)).toBe(false);
      expect(isSupportedCheckDefinition("check:kind", 42)).toBe(false);
      expect(normalizeCheckDefinition("CHECK (\n  (a  =  1) )")).toBe("CHECK ((a = 1))");
      // grouping is never erased: these two differ and stay different
      expect(normalizeCheckDefinition("(a OR b) AND c")).not.toBe(
        normalizeCheckDefinition("a OR (b AND c)"),
      );
    });
  });

  it("a HEALTHY shipment schema (eight items, six-kind CHECK) missing only return_request_id is withheld, naming exactly that column", async () => {
    const { core } = coreAnswering(async () =>
      withDefinition("check:kind", KIND_CHECK_SIX_KINDS).filter(
        (row) => row.item !== "column:inventory.inventory_adjustments.return_request_id",
      ),
    );

    await expect(probeShipmentCommitSchema(core)).resolves.toEqual({
      ready: false,
      missing: ["column:inventory.inventory_adjustments.return_request_id"],
    });
  });

  it("the return_request_id of ANOTHER table or schema never satisfies the ninth item", async () => {
    const { core } = coreAnswering(async () => [
      ...ALL.filter(
        (row) => row.item !== "column:inventory.inventory_adjustments.return_request_id",
      ),
      { item: "column:returns.return_requests.return_request_id" },
      { item: "column:inventory.other_table.return_request_id" },
    ]);

    await expect(probeShipmentCommitSchema(core)).resolves.toEqual({
      ready: false,
      missing: ["column:inventory.inventory_adjustments.return_request_id"],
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

    it("matches exactly the seven schema/table/column pairs", async () => {
      const sql = await statement();

      expect(sql).toMatch(
        /table_schema = 'fulfillment'\s+AND\s+c?\.?table_name = 'fulfillment_orders'\s+AND\s+c?\.?column_name IN \('dispatched_at', 'manual_carrier_name', 'tracking_url'\)/,
      );
      expect(sql).toMatch(
        /table_schema = 'inventory'\s+AND\s+c?\.?table_name = 'inventory_adjustments'\s+AND\s+c?\.?column_name IN \('order_ref', 'fulfillment_order_id', 'return_request_id', 'refund_request_id'\)/,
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

    it("returns each CHECK's complete deparsed definition for validation (no substring tests in SQL)", async () => {
      const sql = await statement();

      expect(sql).toContain("SELECT 'check:kind', pg_get_constraintdef(k.oid)");
      expect(sql).toContain("SELECT 'check:order_shipment', pg_get_constraintdef(k.oid)");
      expect(sql).not.toMatch(/strpos|LIKE|position\(/i);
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
