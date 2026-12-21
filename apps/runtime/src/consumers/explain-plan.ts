/**
 * Helpers that read an `EXPLAIN (FORMAT JSON)` result as a TREE (never by substring), used by the gated reconciler
 * plan guards (case 23h) and unit-tested without a database in `explain-plan.test.ts`.
 */

export type PlanNode = Record<string, unknown>;

/** The two indexes that legitimately serve the reconciler's anti-join over `order_shipment` rows. */
export const ADJUSTMENT_SHIPMENT_INDEXES: readonly string[] = [
  "inventory_adjustments_order_shipment_once_idx",
  "inventory_adjustments_order_ledger_idx",
];

/**
 * Every node of an `EXPLAIN (FORMAT JSON)` result, found by walking the `Plan` / `Plans` tree. Accepts the raw
 * `$queryRawUnsafe` rows: the `QUERY PLAN` cell is either the parsed JSON array or its text.
 */
export function planNodes(rows: readonly { "QUERY PLAN": unknown }[]): PlanNode[] {
  const found: PlanNode[] = [];
  const visit = (node: unknown): void => {
    if (typeof node !== "object" || node === null) return;
    const current = node as PlanNode;
    found.push(current);
    const children = current["Plans"];
    if (Array.isArray(children)) children.forEach(visit);
  };
  for (const row of rows) {
    const cell: unknown =
      typeof row["QUERY PLAN"] === "string"
        ? (JSON.parse(row["QUERY PLAN"]) as unknown)
        : row["QUERY PLAN"];
    const roots = Array.isArray(cell) ? cell : [cell];
    for (const root of roots) {
      if (typeof root === "object" && root !== null) visit((root as PlanNode)["Plan"]);
    }
  }
  return found;
}

/** `lhs = rhs` conjuncts of an `Index Cond` string (parentheses dropped; non-equality conjuncts are ignored). */
function equalities(cond: unknown): [string, string][] {
  if (typeof cond !== "string") return [];
  const flat = cond.replace(/[()]/g, " ").replace(/\s+/g, " ").trim();
  const result: [string, string][] = [];
  for (const part of flat.split(/\s+AND\s+/i)) {
    const match = /^(.+?)\s=\s(.+)$/.exec(part.trim());
    if (match?.[1] !== undefined && match[2] !== undefined) {
      result.push([match[1].trim(), match[2].trim()]);
    }
  }
  return result;
}

const isColumn = (side: string, column: string): boolean =>
  new RegExp(`^(?:[A-Za-z_]\\w*\\.)?${column}$`).test(side);

/** True when the scan's OWN `Index Cond` equates `tenant_id` (any alias, either operand order) with something. */
export function indexCondHasTenant(node: PlanNode): boolean {
  return equalities(node["Index Cond"]).some(
    ([left, right]) => isColumn(left, "tenant_id") || isColumn(right, "tenant_id"),
  );
}

/**
 * True when the scan's OWN `Index Cond` equates `fulfillment_order_id` with the outer order id (`fo.id`), in either
 * operand order. A `Join Filter` or a heap `Filter` never counts: only the index condition bounds the index access.
 */
export function indexCondHasFulfillment(node: PlanNode, outer = "fo.id"): boolean {
  return equalities(node["Index Cond"]).some(
    ([left, right]) =>
      (isColumn(left, "fulfillment_order_id") && right === outer) ||
      (isColumn(right, "fulfillment_order_id") && left === outer),
  );
}

/** Index scans of the plan that use one of the allowed `inventory_adjustments` shipment indexes. */
export function allowedAdjustmentScans(nodes: readonly PlanNode[]): PlanNode[] {
  return nodes.filter(
    (node) =>
      typeof node["Index Name"] === "string" &&
      ADJUSTMENT_SHIPMENT_INDEXES.includes(node["Index Name"]),
  );
}

export function seqScansOfAdjustments(nodes: readonly PlanNode[]): PlanNode[] {
  return nodes.filter(
    (node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === "inventory_adjustments",
  );
}

/** Small-fixture guard: an allowed adjustments index scan whose own `Index Cond` carries the tenant equality. */
export function hasTenantBoundedAdjustmentScan(nodes: readonly PlanNode[]): boolean {
  return allowedAdjustmentScans(nodes).some(indexCondHasTenant);
}

/**
 * Large-tenant guard: an allowed adjustments index scan whose own `Index Cond` carries BOTH the tenant equality and
 * `fulfillment_order_id = fo.id`, i.e. a selective per-order probe — not a tenant-wide bitmap that is materialized and
 * replayed for every outer order.
 */
export function hasSelectiveAdjustmentProbe(nodes: readonly PlanNode[]): boolean {
  return allowedAdjustmentScans(nodes).some(
    (node) => indexCondHasTenant(node) && indexCondHasFulfillment(node),
  );
}

export function usesIndex(nodes: readonly PlanNode[], indexName: string): boolean {
  return nodes.some((node) => node["Index Name"] === indexName);
}
