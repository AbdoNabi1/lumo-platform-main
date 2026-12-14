import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

/**
 * Wave 3b-1b-2: the activation runbook (`docs/ops/w3b1b2-activation-runbook.md`) and the owner's Q1 SQL
 * (`docs/ops/w3b1b2-owner-counts.sql`) are part of the release contract, so what they must say is pinned here.
 * The files are read as text; nothing here touches a database. Only repo-internal facts are pinned: the owner's
 * copy of the SQL under `morbeh-migrations/` lives outside the repository and is not testable in CI.
 */
const root = resolve(__dirname, "..", "..", "..");
const read = (relative: string): string =>
  readFileSync(resolve(root, relative), "utf8").replace(/\r\n/g, "\n");

const RUNBOOK_PATH = "docs/ops/w3b1b2-activation-runbook.md";
const SQL_PATH = "docs/ops/w3b1b2-owner-counts.sql";
const RUNBOOK = read(RUNBOOK_PATH);
const SQL = read(SQL_PATH);

const squash = (text: string): string => text.replace(/\s+/g, " ");
const FLAT = squash(RUNBOOK);

/** The statements of the SQL file with `--` comments removed. */
function statements(sql: string): string[] {
  const withoutComments = sql
    .split("\n")
    .map((line) => line.replace(/--.*$/, ""))
    .join("\n");
  return withoutComments
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/** Positions of `needles` in the runbook, asserting each exists. */
const positions = (needles: readonly string[]): number[] =>
  needles.map((needle) => {
    const index = RUNBOOK.indexOf(needle);
    expect(index, `missing: ${needle}`).toBeGreaterThanOrEqual(0);
    return index;
  });

/** The text from heading `from` up to (not including) heading `to`: one section of the runbook. */
const between = (from: string, to: string): string => {
  const [start, end] = positions([from, to]);
  return squash(RUNBOOK.slice(start, end));
};

beforeEach(() => {
  expect.hasAssertions();
});

describe("docs/ops/w3b1b2-owner-counts.sql — the owner's Q1", () => {
  const all = statements(SQL);

  it("is exactly ONE read-only statement (the SQL Editor shows only the last result)", () => {
    expect(all.length).toBe(1);
    expect(all[0]).toMatch(/^WITH\b/i);
    expect(all[0]).not.toMatch(
      /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|COPY|VACUUM|REINDEX|ANALYZE|REFRESH|CALL|DO|EXECUTE|SET|LOCK|FOR\s+(UPDATE|SHARE))\b/i,
    );
  });

  it("is single-tenant tenant-local, compared as text", () => {
    expect(squash(SQL)).toContain("SELECT 'tenant-local'::text AS tenant_id");
    expect(squash(SQL)).toContain("f.tenant_id::text = p.tenant_id");
  });
});

describe(`${RUNBOOK_PATH} — Q1 and the O-5 handling rule`, () => {
  it("names the owner SQL file that exists in the repository, and one run in the Supabase SQL Editor", () => {
    expect(FLAT).toContain(SQL_PATH);
    expect(SQL.length).toBeGreaterThan(0);
    expect(FLAT).toContain("Supabase SQL Editor");
    expect(FLAT).toContain("one read-only statement");
    expect(FLAT).toContain("`tenant-local`");
  });

  it("every anomaly counter the runbook gates on is a real output column of the SQL, as is accounting_ok", () => {
    const gating = [
      "ambiguous_items",
      "orphan_items",
      "mismatched_items",
      "duplicate_line_entries",
      "over_allocated_lines",
      "over_shipped_lines",
      "unknown_status_fulfilments",
      "dispatch_marker_anomalies",
      "bad_quantity_items",
      "fulfilments_without_order",
    ];
    const context = [
      "partial_status_orders",
      "failed_fulfilments",
      "closed_after_delivery_fulfilments",
      "orders_with_several_consuming",
      "other_tenant_fulfilments",
    ];
    for (const column of [...gating, ...context, "accounting_ok"]) {
      expect(FLAT, `runbook names ${column}`).toContain(`\`${column}\``);
      expect(SQL, `SQL outputs ${column}`).toMatch(new RegExp(`AS ${column}\\b`));
    }
  });

  it("blocks on any non-zero class until Opus records a written decision per class (O-5), with no silent clamping", () => {
    const step1 = between("## 1. Q1 on production", "## 2. Railway pre-reads");
    expect(step1).toContain("before the merge");
    expect(step1).toContain("`accounting_ok = true`");
    expect(step1).toContain("blocks the release");
    expect(step1).toContain("one decision **per non-zero anomaly class**");
    expect(step1).toContain("every** non-zero class has its written decision");
    expect(step1).toContain("never clamps silently");
    expect(step1).toContain("The SQL itself is never edited to hide a count");
    expect(step1).toContain("`LEGACY_FULFILMENT_AMBIGUOUS`");
  });
});

describe(`${RUNBOOK_PATH} — the activation order`, () => {
  it("states that there is no migration and no API downtime window", () => {
    expect(FLAT).toContain("There is no database migration in this wave");
    expect(FLAT).toContain("No API downtime window is needed");
    expect(FLAT).toContain("Production is never migrated with `prisma migrate deploy`");
  });

  it("orders: gates, Q1, pre-reads/holds, merge, fast-forward, worker, runtime-api, admin-web, SHAs + flag-off smoke, flag on, capability true", () => {
    const order = positions([
      "## 0. Gates",
      "## 1. Q1 on production",
      "## 2. Railway pre-reads and holds",
      "## 3. Merge the PR",
      "## 4. Fast-forward `morbeh/w0-w17-w12`",
      "## 5. Verify the worker",
      "## 6. Verify `runtime-api`",
      "## 7. Deploy `admin-web` and verify",
      "## 8. Verify both SHAs, then the flag-off smoke",
      "## 9. Activate",
      "## 10. Verify capability true",
    ]);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("names the flag, deploys the API with it off first, then admin-web, and flips it only after both SHAs are verified", () => {
    expect(FLAT).toContain("`PARTIAL_FULFILLMENT_ENABLED`");
    expect(FLAT).toContain(
      "`PARTIAL_FULFILLMENT_ENABLED` is **not** touched: absent means `false`",
    );
    const step9 = between("## 9. Activate", "## 10. Verify capability true");
    expect(step9).toContain("`runtime-api` → Variables");
    expect(step9).toContain("`PARTIAL_FULFILLMENT_ENABLED` = `true`");
    expect(step9).toContain("read once at boot, so the redeploy **is** the activation");
    expect(step9).toContain("**only**");
    expect(step9).toContain("same merge SHA");
    expect(step9).toContain("steps 0–8 are recorded and green");
    const step8 = between("## 8. Verify both SHAs", "## 9. Activate");
    expect(step8).toContain("all four equal");
    expect(step8).toContain("`PARTIAL_FULFILLMENT_DISABLED`");
    expect(step8).toContain("`OVER_FULFILLMENT`");
  });

  it("deploys runtime-api (flag off) before admin-web, and holds admin-web (source branch UNKNOWN, read first)", () => {
    expect(FLAT).toContain("`admin-web`'s source branch is UNKNOWN");
    const step2 = between("## 2. Railway pre-reads and holds", "## 3. Merge the PR");
    expect(step2).toContain("Hold `admin-web`");
    expect(step2).toContain("disconnect the branch trigger");
    expect(step2).toContain("Automatic deployments");
    expect(step2).toContain("If the UI offers neither control, release stops and Opus asks");
    expect(step2).toContain("Settings → Source");
    expect(step2).toContain("prisma migrate deploy");
    expect(step2).toContain("RAILWAY_DEPLOYMENT_OVERLAP_SECONDS=0");
    expect(step2).toContain("RAILWAY_DEPLOYMENT_DRAINING_SECONDS");
    const step7 = between("## 7. Deploy `admin-web` and verify", "## 8. Verify both SHAs");
    expect(step7).toContain("merge SHA");
    expect(step7).toContain("**Re-enable**");
    const step6 = between("## 6. Verify `runtime-api`", "## 7. Deploy `admin-web` and verify");
    expect(step6).toContain("New ACTIVE alone is **insufficient**");
    expect(step6).toContain("**REMOVED**");
    expect(step6).toContain('"supportsPartialFulfillment": false');
    expect(step6).toContain("`GET /api/v1/orders/:orderId`");
    expect(step6).toContain("**STOP**");
    expect(step6).toContain("stop-before-start");
    expect(step6).toContain("Do not equate a timer stop or a configured drain duration");
  });

  it("fast-forwards the shared deploy branch without force and states that the worker must redeploy", () => {
    const step4 = between("## 4. Fast-forward `morbeh/w0-w17-w12`", "## 5. Verify the worker");
    expect(step4).toContain("no force, no rewrite");
    expect(FLAT).toContain(
      "`runtime-api` and `worker` deploy from the branch **`morbeh/w0-w17-w12`**",
    );
    expect(FLAT).toContain("## Does the worker redeploy? Yes");
    expect(FLAT).toContain("must run the merge SHA");
    expect(FLAT).toContain("no variable or setting change");
  });

  it("verifies the worker by the real startup evidence", () => {
    const step5 = between("## 5. Verify the worker", "## 6. Verify `runtime-api`");
    for (const needle of [
      "exactly one ACTIVE deployment",
      "**REMOVED**",
      "**`worker.consumers_registered`**",
      "`delivery: direct`",
      'consumerGroup: "inventory.shipment-commit"',
      'consumerGroup: "inventory.cancel-cleanup"',
      "`inventory.shipment_commit.reconcile`",
      "`inventory.shipment_commit.schema_missing`",
      "`inventory.shipment_commit.delivery_withheld`",
      "`/readyz`",
    ]) {
      expect(step5).toContain(needle);
    }
  });

  it("proves the stale tab with a real open tab, and the quantity-5 flag-off sequence", () => {
    const step10 = between("## 10. Verify capability true", "## Rollback");
    expect(step10).toContain('"supportsPartialFulfillment": true');
    expect(step10).toContain("a real open tab, not a unit test");
    expect(step10).toContain("`fulfillmentUiVersion`");
    expect(step10).toContain("no write");
    expect(step10).toContain("Repeat Q1");
    const step8 = between("## 8. Verify both SHAs", "## 9. Activate");
    expect(step8).toContain("Fulfil **2** units");
    expect(step8).toContain("Fulfil **1** more");
    expect(step8).toContain("Request **5**");
    expect(step8).toContain("quantity 5");
    // the tab is opened BEFORE the release, on the old admin-web
    expect(between("## 2. Railway pre-reads and holds", "## 3. Merge the PR")).toContain(
      "Open the pre-activation tab",
    );
  });

  it("gates on final-head CI with executed (non-skipped) counts and a pinned release-head SHA; GitHub billing is called out", () => {
    const gates = between("## 0. Gates", "## 1. Q1 on production");
    expect(gates).toContain("Final-head CI green");
    expect(gates).toContain("executed");
    expect(gates).toContain('never "skipped"');
    expect(gates).toContain("Release-head SHA pin");
    expect(gates).toContain("billing-blocked");
    expect(gates).toContain("Local test runs do **not** satisfy this gate");
    expect(gates).toContain("Sol's written acceptance");
    expect(gates).toContain("**No migration.**");
    expect(gates).toContain("no `migration.sql` may be added by this wave");
    for (const gated of [
      "prisma-create-fulfillment.integration.test.ts",
      "prisma-ensure-carrier-target.integration.test.ts",
      "owner-counts-sql.integration.test.ts",
      "prisma-order-lines-query.integration.test.ts",
      "inventory-shipment-commit.consumers.integration.test.ts",
    ]) {
      expect(gates).toContain(gated);
    }
    expect(FLAT).toContain("Green CI alone is **not** authorization to activate");
  });

  it("writes the unsupported rollbacks exactly and keeps the stop-partial-writes rollback", () => {
    const rollback = between("## Rollback", "## Evidence table");
    expect(rollback).toContain("set `PARTIAL_FULFILLMENT_ENABLED` to `false`");
    expect(rollback).toContain("redeploy it");
    expect(FLAT).toContain(
      "Rolling back to an OLD API or OLD admin-web is unsupported once partial records exist",
    );
    expect(FLAT).toContain(
      "Stop partial writes first (flag false, redeploy `runtime-api`) and keep the new readers",
    );
    expect(FLAT).toContain("Never roll back only one side");
    expect(FLAT).toContain("An old API creates fulfilments unguarded");
  });

  it("has the evidence table rows for both SHAs, the flag flip, the stale tab and both Q1 rows", () => {
    const table = between("## Evidence table", "## Unsupported");
    for (const row of [
      "Release-head SHA (pinned)",
      "Merge SHA (deployment SHA)",
      "Q1 row before",
      "Q1 row after",
      "O-5 written decision per non-zero class",
      "`admin-web` source branch",
      "Four-SHA comparison",
      "Flag set true at",
      "Capability true",
      "Stale-tab result",
    ]) {
      expect(table).toContain(row);
    }
  });
});

describe("repo-internal facts the runbook relies on", () => {
  const source = (relative: string): string => read(relative);

  it("the error codes the smoke expects exist in the fulfilment domain", () => {
    const errors = source("services/fulfillment/src/domain/errors.ts");
    for (const code of [
      "OVER_FULFILLMENT",
      "PARTIAL_FULFILLMENT_DISABLED",
      "CARRIER_PARTIAL_UNSUPPORTED",
      "LEGACY_FULFILMENT_AMBIGUOUS",
    ]) {
      expect(errors, code).toContain(`"${code}"`);
      expect(FLAT, code).toContain(`\`${code}\``);
    }
  });

  it("the flag defaults to off and only the exact word true turns it on (read once at boot)", () => {
    const config = source("apps/runtime/src/config.ts");
    expect(config).toMatch(
      /PARTIAL_FULFILLMENT_ENABLED: z\s*\.string\(\)\s*\.default\("false"\)\s*\.transform\(\(v\) => v\.trim\(\)\.toLowerCase\(\) === "true"\)/,
    );
    expect(FLAT).toContain("exactly the word `true`");
  });

  it("the capability field and the stale-UI version field exist where the runbook says", () => {
    expect(source("apps/admin/src/http/admin-routes.ts")).toContain("supportsPartialFulfillment");
    expect(source("apps/admin-web/src/lib/fulfillment/ui-version.ts")).toContain(
      '"fulfillmentUiVersion"',
    );
    expect(source("apps/admin-web/src/lib/api/orders.ts")).toContain(
      "/api/v1/orders/${encodeURIComponent(orderId)}",
    );
  });

  it("the deploy branch, services and the flag are named consistently with .env.example and the Railway README", () => {
    const env = source(".env.example");
    expect(env).toContain("# PARTIAL_FULFILLMENT_ENABLED=false");
    expect(env).toContain(RUNBOOK_PATH);
    const readme = source("infrastructure/railway/README.md");
    expect(readme).toContain("`PARTIAL_FULFILLMENT_ENABLED`");
    for (const service of ["runtime-api", "worker", "admin-web"]) {
      expect(FLAT).toContain(`\`${service}\``);
    }
  });

  it("the worker facts: both groups on topics the worker consumes are registered by the unchanged consumers", () => {
    const consumers = source("apps/runtime/src/consumers/inventory-shipment-commit.consumers.ts");
    expect(consumers).toContain('"inventory.shipment-commit"');
    expect(consumers).toContain('"inventory.cancel-cleanup"');
    expect(source("apps/runtime/src/worker.ts")).toContain("worker.consumers_registered");
  });
});
