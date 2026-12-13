import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { WORKER_CONSUMED_TOPICS } from "./kafka-topics/topic-inventory";

/**
 * Wave 3b-1b-1: the two operational documents T3-B ships (`docs/ops/w3b1b1-owner-counts.sql`,
 * `docs/ops/w3b1b1-rollout-runbook.md`) are part of the release contract, so what they must say — and, for the SQL, must
 * NOT be able to do — is pinned here. These tests read the files as text; nothing here touches a database.
 */
const root = resolve(__dirname, "..", "..", "..");
const read = (relative: string): string =>
  readFileSync(resolve(root, relative), "utf8").replace(/\r\n/g, "\n");

const SQL = read("docs/ops/w3b1b1-owner-counts.sql");
const RUNBOOK = read("docs/ops/w3b1b1-rollout-runbook.md");

const squash = (text: string): string => text.replace(/\s+/g, " ");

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

beforeEach(() => {
  expect.hasAssertions();
});

describe("docs/ops/w3b1b1-owner-counts.sql — read-only owner queries", () => {
  const all = statements(SQL);

  it("has the expected blocks: P1 (4), P2 (6), O-6 (4), P3 (6)", () => {
    expect(all.length).toBe(20);
    for (const id of ["1.1", "1.4", "2.1", "2.6", "3.1", "3.4", "4.1", "4.6"]) {
      expect(SQL).toContain(`-- ${id}  `);
    }
  });

  it("every statement is a SELECT (or WITH … SELECT): nothing in it can write", () => {
    for (const statement of all) {
      expect(statement).toMatch(/^(SELECT|WITH)\b/i);
    }
  });

  it("contains no write, DDL, lock or maintenance keyword outside comments", () => {
    const code = all.join(";\n");
    expect(code).not.toMatch(
      /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|REVOKE|COPY|VACUUM|REINDEX|ANALYZE|REFRESH|CALL|DO|EXECUTE|SET|LOCK|FOR\s+(UPDATE|SHARE))\b/i,
    );
  });

  it("P1 and P2 match exactly the five schema/table/column pairs, written as exact tuples", () => {
    const pairs = [
      "('inventory', 'inventory_adjustments', 'order_ref')",
      "('inventory', 'inventory_adjustments', 'fulfillment_order_id')",
      "('fulfillment', 'fulfillment_orders', 'manual_carrier_name')",
      "('fulfillment', 'fulfillment_orders', 'tracking_url')",
      "('fulfillment', 'fulfillment_orders', 'dispatched_at')",
    ];
    const flat = squash(SQL);
    for (const pair of pairs) {
      // once in P1 (expects none) and once in P2 (expects all five)
      expect(flat.split(pair).length - 1).toBe(2);
    }
    // never the old name-only match that also catches the existing fulfillment_orders.order_ref
    expect(flat).not.toMatch(/column_name IN \('order_ref'/);
  });

  it("P1 expects none and P2 expects all five", () => {
    expect(SQL).toMatch(/1\.3[^\n]*EXPECT: 0 rows/);
    expect(SQL).toMatch(/2\.1[^\n]*EXPECT: 5 rows/);
  });

  it("P2 covers every new object: CHECKs (validated, on the ledger table), both indexes (valid, ready), RLS, policies, no rows written", () => {
    const flat = squash(SQL);
    for (const needle of [
      "inventory_adjustments_kind_check",
      "inventory_adjustments_order_shipment_check",
      "c.convalidated",
      "inventory_adjustments_order_shipment_once_idx",
      "fulfillment_orders_dispatched_idx",
      "x.indisvalid",
      "x.indisready",
      "x.indisunique",
      "c.relrowsecurity",
      "c.relforcerowsecurity",
      "pg_policies",
      "shipment_commit_sweep_read",
      "kind = 'order_shipment'",
      "dispatched_at IS NOT NULL",
    ]) {
      expect(flat).toContain(needle);
    }
    // the CHECKs and indexes are qualified to their TABLE, not matched by name alone
    expect(flat).toContain("n.nspname = 'inventory' AND t.relname = 'inventory_adjustments'");
  });

  it("O-6 compares tenant ids as text against the directory read under the platform scope and reports the platform scope separately", () => {
    const flat = squash(SQL);
    expect(flat).toContain("tenancy.tenants");
    expect(flat).toContain("t.id::text AS tenant_id");
    expect(flat).toContain("t.tenant_id = p.platform_tenant_id");
    expect(flat).toContain("fo.tenant_id::text AS tenant_id");
    expect(flat).toContain("covered_by_platform_visit_only");
    expect(flat).toContain("uncovered_tenants");
    expect(flat).toContain("REPLACE_WITH_TENANT_DEFAULT_ID");
    // single mode: only the configured tenant is visited
    expect(flat).toContain("other_tenants");
    // suspended and cancelled rows are part of the directory: no status filter on the coverage side
    expect(flat).not.toMatch(/t\.status\s*(=|<>|IN)/i);
  });

  it("P3 recognises a live acknowledgement ONLY through the outbox witness, never by equating event and fulfilment ids", () => {
    const flat = squash(SQL);
    // fulfilment uuid joined directly ONLY to the reconcile marker
    expect(flat).toContain("p.consumer_group = 'inventory.shipment-commit.reconcile'");
    // live: tenant match, key = fulfilment id as text, dispatch topic, then marker.message_id = outbox.id
    expect(flat).toContain("o.tenant_id = x.tenant_id AND o.key = x.id::text");
    expect(flat).toContain("o.topic = 'fulfillment.order.shipment_dispatched.v1'");
    expect(flat).toContain("JOIN platform.inbox_processed_events p ON p.message_id = o.id");
    expect(flat).toContain("p.consumer_group = 'inventory.shipment-commit')");
    // the superseded pattern that joined the live group straight to the fulfilment id
    expect(flat).not.toMatch(/consumer_group IN \('inventory\.shipment-commit',/);
  });

  it("P3 keeps every bucket and separates acknowledgement-unknown from proven pending", () => {
    for (const bucket of [
      "cancelled_order_hold",
      "pre_cutover_drift",
      "new_committed_remainder",
      "new_acknowledged_anomaly",
      "new_pending_proven",
      "new_published_without_ack",
      "new_acknowledgement_unknown",
      "ambiguous_closed",
      "ordinary_unshipped_hold",
    ]) {
      expect(SQL).toContain(`'${bucket}'`);
    }
    // rows / units / distinct orders, per tenant
    const flatSql = squash(SQL);
    expect(flatSql).toContain("count(*) AS reservation_rows");
    expect(flatSql).toContain("sum(quantity) AS units");
    expect(flatSql).toContain("count(DISTINCT reference) AS distinct_orders");
    // shipped statuses include delivery_failed / returned, dispatched_at-aware closed with the legacy tracking fallback
    expect(SQL).toContain("'delivery_failed', 'returned'");
    expect(SQL).toContain(
      "fo.dispatched_at IS NOT NULL OR fo.delivered_at IS NOT NULL OR fo.tracking_number IS NOT NULL",
    );
    // cancellation is derived from order_events, not a status column
    expect(SQL).toContain("orders.order_events");
  });

  it("counts fake data in BOTH tables and groups pending / dead-lettered work by tenant, missing tenant explicit", () => {
    const flat = squash(SQL);
    expect(flat).toContain(
      "FROM fulfillment.fulfillment_orders WHERE carrier_reference->>'carrier' = 'offline-carrier'",
    );
    expect(flat).toContain("FROM shipping.shipments WHERE carrier = 'offline-carrier'");
    expect(flat).toContain("COALESCE(tenant_id, '(unattributed)') AS tenant_id, topic");
    expect(flat).toContain(
      "COALESCE(headers->>'tenantId', '(unattributed)') AS tenant_id, consumer_group, topic",
    );
  });

  it("names only topics the worker really consumes", () => {
    const named = [...SQL.matchAll(/'([a-z]+\.[a-z_]+\.[a-z_]+\.v\d+)'/g)].map((m) => m[1]);
    expect(new Set(named)).toEqual(
      new Set(["fulfillment.order.shipment_dispatched.v1", "orders.order.cancelled.v1"]),
    );
    for (const topic of named) expect(WORKER_CONSUMED_TOPICS).toContain(topic as string);
  });
});

describe("docs/ops/w3b1b1-rollout-runbook.md", () => {
  const flat = squash(RUNBOOK);
  const at = (needle: string): number => {
    const index = RUNBOOK.indexOf(needle);
    expect(index, `missing: ${needle}`).toBeGreaterThanOrEqual(0);
    return index;
  };

  it("applies the migration by the owner's hand-written SQL in the Supabase SQL Editor, never prisma migrate deploy", () => {
    expect(flat).toContain("Supabase SQL Editor");
    expect(flat).toContain("20261213000000_inventory_order_shipment");
    expect(flat).toMatch(/never[^.]*`prisma migrate deploy`/i);
    expect(flat).toContain("`prisma migrate resolve`");
    expect(flat).toContain("separately reviewed history-reconciliation procedure");
    expect(flat).toContain("Do not replay or baseline older migrations");
    expect(flat).toContain("do not improvise reruns of non-idempotent ALTER statements");
    // CI alone uses migrate deploy, against its fresh throwaway database
    expect(flat).toContain("CI alone");
  });

  it("flags the runtime-api pre-deploy command so a deploy cannot run migrate deploy in production", () => {
    expect(flat).toContain("Pre-deploy");
    expect(flat).toContain("runtime-api.railway.json");
  });

  it("orders the cutover: P1, migration, P2, O-6, P3 before — HOLD runtime-api — fast-forward — verify worker — remove old API — new API", () => {
    const order = [
      "P1 (pre-migration)",
      "Apply the migration",
      "P2 (post-migration)",
      "O-6 tenant coverage",
      "P3 counts BEFORE",
      "HOLD runtime-api",
      "Fast-forward `morbeh/w0-w17-w12`",
      "Verify the worker",
      "Remove the active runtime-api deployment",
      "Deploy the merge SHA on runtime-api",
      "P3 counts AFTER",
    ].map(at);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  /** The text from `from` up to (not including) `to`: one numbered section of the runbook. */
  const between = (from: string, to: string): string => squash(RUNBOOK.slice(at(from), at(to)));

  it("takes P1 / the migration / P2 from a pinned, reviewed, CI-green PR head, and only afterwards the merge SHA (no circular prerequisite)", () => {
    const beforeMerge = between("## Gates before step 1", "## 8. Fast-forward");
    // the pre-merge migration source is the release-head SHA …
    expect(beforeMerge).toContain("release-head SHA");
    expect(beforeMerge).toContain("reviewed, CI-green head commit of the PR");
    expect(beforeMerge).toContain("at the release-head SHA");
    expect(beforeMerge).toContain("git rev-parse <release-head-SHA>");
    // … and nothing up to step 8 asks for a merge SHA to obtain or apply the file
    expect(beforeMerge).not.toMatch(/at the merge SHA/i);
    expect(beforeMerge).not.toMatch(/migration file from (that|the) merge SHA/i);
    expect(beforeMerge).toContain("the merge SHA does not exist before step 8");
    // the no-merge-before-P2 rule stays
    expect(flat).toContain("No merge, no deploy until P2 is green");
  });

  it("merges only after P2/O-6, records the actual merge SHA, and verifies the migration blob is identical BEFORE the source-branch fast-forward", () => {
    const step8 = between("## 8. Fast-forward", "## 9. Verify the worker");
    expect(step8).toContain("Only now");
    expect(step8).toContain("P2 and O-6 are green and recorded");
    const merge = step8.indexOf("Merge the PR and record the actual **merge SHA**");
    const verify = step8.indexOf("Verify the migration is the one that was applied");
    const forward = step8.indexOf("fast-forward the branch to the merge commit");
    expect(merge).toBeGreaterThanOrEqual(0);
    expect(verify).toBeGreaterThan(merge);
    expect(forward).toBeGreaterThan(verify);
    expect(step8).toContain(
      "git rev-parse <merge-SHA>:packages/db/prisma/schema/migrations/20261213000000_inventory_order_shipment/migration.sql",
    );
    expect(step8).toContain("git rev-parse <release-head-SHA>:<same path>");
    expect(step8).toContain("If they differ → **STOP**");
    expect(step8).toContain("Only after step 2 passes");
    // the evidence table records both SHAs and both blob ids
    expect(flat).toContain("Release-head SHA (P1 / migration / P2 source)");
    expect(flat).toContain("Migration blob id at release-head / at merge");
    expect(flat).toContain("Merge SHA (deployment SHA)");
  });

  it("holds runtime-api with the Railway control, verifies the hold, and stops if the UI offers neither control", () => {
    expect(flat).toContain("Automatic deployments");
    expect(flat).toContain("disconnect the branch trigger");
    expect(flat).toContain("verify");
    expect(flat).toContain("If the UI offers neither control, release stops and Opus asks");
    expect(flat).toContain("Do not fast-forward `morbeh/w0-w17-w12` until that hold is effective");
  });

  it("is a controlled stop-before-start: old API REMOVED and the public healthz failing BEFORE the new API starts", () => {
    expect(flat).toContain("stop-before-start");
    expect(flat).toContain("REMOVED");
    expect(flat).toContain("public healthz fails");
    expect(flat).toContain("A post-activation screenshot alone is insufficient");
    expect(flat).toContain(
      "do not equate a timer stop or configured drain duration with a completed drain",
    );
    expect(flat).toContain("Expected API downtime: 1-3 minutes");
    expect(flat).toContain("re-enable");
  });

  it("verifies the worker: one active deployment, old REMOVED, both groups, reconciler line, readiness", () => {
    for (const needle of [
      "inventory.shipment-commit",
      "inventory.cancel-cleanup",
      "inventory.shipment_commit.reconcile",
      "inventory.shipment_commit.schema_missing",
      "inventory.shipment_commit.delivery_withheld",
      "/readyz",
      "exactly one ACTIVE",
      "every old worker/relay REMOVED",
    ]) {
      expect(flat).toContain(needle);
    }
  });

  it("names the REAL startup log as the worker-group evidence, with both group/topic pairs, not a consumer count", () => {
    const step9 = between("## 9. Verify the worker", "## 10. Remove the active");
    expect(step9).toContain("`worker.consumers_registered`");
    expect(step9).toContain("`delivery: direct`");
    expect(step9).toContain('consumerGroup: "inventory.shipment-commit"');
    expect(step9).toContain('topic: "fulfillment.order.shipment_dispatched.v1"');
    expect(step9).toContain('consumerGroup: "inventory.cancel-cleanup"');
    expect(step9).toContain('topic: "orders.order.cancelled.v1"');
    expect(step9).toContain("is **not** evidence of either group");
    // the topics the runbook promises are topics the worker really consumes
    expect(WORKER_CONSUMED_TOPICS).toContain("fulfillment.order.shipment_dispatched.v1");
    expect(WORKER_CONSUMED_TOPICS).toContain("orders.order.cancelled.v1");
  });

  it("records the Railway mechanism variables and the evidence to keep", () => {
    expect(flat).toContain("RAILWAY_DEPLOYMENT_OVERLAP_SECONDS");
    expect(flat).toContain("RAILWAY_DEPLOYMENT_DRAINING_SECONDS");
    expect(flat).toContain("SHIPMENT_COMMIT_RECONCILE_INTERVAL_MS");
    expect(flat).toContain("Record migration output, P2 and service SHAs");
  });

  it("states the unsupported rollbacks verbatim (Sol 2 #1 / Sol 3 #1)", () => {
    expect(flat).toContain(
      "Rolling back to an API with unconditional cancellation release, or a worker without cancellation cleanup, is unsupported while new dispatches/cancellations can occur: keep the compatible worker/API or stop those operations until compatibility is restored.",
    );
    expect(flat).toContain(
      "The reconciler protects discarded DISPATCH events only while the required reservation has not been released; it does not make arbitrary API-first or old-cancellation overlap safe.",
    );
    expect(flat).toContain(
      "No API activation or compatible-service rollback bypasses these conditions.",
    );
    expect(flat).toContain("API-before-migration is explicitly unsupported");
    expect(flat).toContain(
      "If the worker boots with the schema absent or partial it stays alive and unready with no delivery loop",
    );
    expect(flat).toContain("a verified worker restart");
  });

  it("does not tell anyone to deploy the API after the worker without removing the old one first", () => {
    expect(flat).not.toMatch(/deploy runtime-api (only )?after the worker/i);
    expect(flat).not.toMatch(/overlap\/draining variables already set/i);
  });
});
