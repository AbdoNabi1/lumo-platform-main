import { beforeEach, describe, expect, it } from "vitest";
import {
  hasSelectiveAdjustmentProbe,
  hasTenantBoundedAdjustmentScan,
  indexCondHasFulfillment,
  indexCondHasTenant,
  planNodes,
  seqScansOfAdjustments,
  usesIndex,
} from "./explain-plan";

beforeEach(() => {
  expect.hasAssertions();
});

const rows = (plan: unknown) => [{ "QUERY PLAN": plan }];

/**
 * The tenant-only shape reported by the gated run of PR #42 (run 50895522633) for case 23h: the anti-join's inner side
 * is a Bitmap Index Scan on the order-ledger index whose `Index Cond` names ONLY the tenant, a heap filter on the kind,
 * then a Materialize that the nested loop replays for every outer order. Reconstructed from that report (the CI log is
 * not available here), keeping exactly the nodes that matter: names, node types, conditions and nesting.
 */
const TENANT_ONLY_PLAN = [
  {
    Plan: {
      "Node Type": "Limit",
      Plans: [
        {
          "Node Type": "Nested Loop",
          "Join Type": "Anti",
          Plans: [
            {
              "Node Type": "Index Scan",
              "Index Name": "fulfillment_orders_dispatched_idx",
              "Relation Name": "fulfillment_orders",
              "Index Cond": "((fo.tenant_id = 'big'::text) AND (fo.dispatched_at IS NOT NULL))",
            },
            {
              "Node Type": "Materialize",
              Plans: [
                {
                  "Node Type": "Bitmap Heap Scan",
                  "Relation Name": "inventory_adjustments",
                  Filter: "((kind = 'order_shipment'::text))",
                  Plans: [
                    {
                      "Node Type": "Bitmap Index Scan",
                      "Index Name": "inventory_adjustments_order_ledger_idx",
                      "Index Cond": "(a.tenant_id = 'big'::text)",
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  },
];

/** The passing two-key shape: a parameterized probe of the once index by (tenant, fulfilment) for each outer order. */
const TWO_KEY_PLAN = [
  {
    Plan: {
      "Node Type": "Limit",
      Plans: [
        {
          "Node Type": "Nested Loop",
          "Join Type": "Anti",
          Plans: [
            {
              "Node Type": "Index Scan",
              "Index Name": "fulfillment_orders_dispatched_idx",
              "Relation Name": "fulfillment_orders",
              "Index Cond": "((fo.tenant_id = 'big'::text) AND (fo.dispatched_at IS NOT NULL))",
            },
            {
              "Node Type": "Index Only Scan",
              "Index Name": "inventory_adjustments_order_shipment_once_idx",
              "Relation Name": "inventory_adjustments",
              "Index Cond": "((a.tenant_id = 'big'::text) AND (a.fulfillment_order_id = fo.id))",
            },
          ],
        },
      ],
    },
  },
];

describe("explain-plan helpers (23h guards, unit level)", () => {
  it("walks the Plan/Plans tree from the parsed array and from its JSON text", () => {
    const fromArray = planNodes(rows(TENANT_ONLY_PLAN));
    const fromText = planNodes(rows(JSON.stringify(TENANT_ONLY_PLAN)));
    expect(fromArray.map((node) => node["Node Type"])).toEqual([
      "Limit",
      "Nested Loop",
      "Index Scan",
      "Materialize",
      "Bitmap Heap Scan",
      "Bitmap Index Scan",
    ]);
    expect(fromText).toEqual(fromArray);
  });

  it("the tenant-only bitmap + Materialize plan PASSES the small-fixture guard but FAILS the large-case guard", () => {
    const nodes = planNodes(rows(TENANT_ONLY_PLAN));
    expect(usesIndex(nodes, "fulfillment_orders_dispatched_idx")).toBe(true);
    expect(seqScansOfAdjustments(nodes)).toEqual([]);
    expect(hasTenantBoundedAdjustmentScan(nodes)).toBe(true);
    expect(hasSelectiveAdjustmentProbe(nodes)).toBe(false);
  });

  it("the passing two-key shape satisfies both guards", () => {
    const nodes = planNodes(rows(TWO_KEY_PLAN));
    expect(usesIndex(nodes, "fulfillment_orders_dispatched_idx")).toBe(true);
    expect(seqScansOfAdjustments(nodes)).toEqual([]);
    expect(hasTenantBoundedAdjustmentScan(nodes)).toBe(true);
    expect(hasSelectiveAdjustmentProbe(nodes)).toBe(true);
  });

  it("reversed equality operands and unqualified columns still count", () => {
    const base = {
      "Node Type": "Index Scan",
      "Index Name": "inventory_adjustments_order_shipment_once_idx",
    };
    for (const cond of [
      "((fo.id = a.fulfillment_order_id) AND ('big'::text = a.tenant_id))",
      "((tenant_id = 'big'::text) AND (fulfillment_order_id = fo.id))",
      "((fo.tenant_id = a.tenant_id) AND (a.fulfillment_order_id = fo.id))",
    ]) {
      const node = { ...base, "Index Cond": cond };
      expect(indexCondHasTenant(node)).toBe(true);
      expect(indexCondHasFulfillment(node)).toBe(true);
    }
  });

  it("a Join Filter or heap Filter naming the fulfilment never counts, nor does an unallowed index", () => {
    const filterOnly = [
      {
        Plan: {
          "Node Type": "Nested Loop",
          "Join Filter": "(a.fulfillment_order_id = fo.id)",
          Plans: [
            {
              "Node Type": "Index Scan",
              "Index Name": "inventory_adjustments_order_shipment_once_idx",
              "Index Cond": "(a.tenant_id = 'big'::text)",
              Filter: "(a.fulfillment_order_id = fo.id)",
            },
          ],
        },
      },
    ];
    const nodes = planNodes(rows(filterOnly));
    expect(hasTenantBoundedAdjustmentScan(nodes)).toBe(true);
    expect(hasSelectiveAdjustmentProbe(nodes)).toBe(false);

    const otherIndex = [
      {
        Plan: {
          "Node Type": "Index Scan",
          "Index Name": "inventory_adjustments_pkey",
          "Index Cond": "((a.tenant_id = 'big'::text) AND (a.fulfillment_order_id = fo.id))",
        },
      },
    ];
    const otherNodes = planNodes(rows(otherIndex));
    expect(hasTenantBoundedAdjustmentScan(otherNodes)).toBe(false);
    expect(hasSelectiveAdjustmentProbe(otherNodes)).toBe(false);
  });

  it("an allowed index with NO tenant index condition fails both guards; a seq scan of the table is found", () => {
    const noTenant = [
      {
        Plan: {
          "Node Type": "Nested Loop",
          Plans: [
            {
              "Node Type": "Index Scan",
              "Index Name": "inventory_adjustments_order_ledger_idx",
              "Index Cond": "(a.kind = 'order_shipment'::text)",
            },
            { "Node Type": "Seq Scan", "Relation Name": "inventory_adjustments" },
            { "Node Type": "Seq Scan", "Relation Name": "fulfillment_orders" },
          ],
        },
      },
    ];
    const nodes = planNodes(rows(noTenant));
    expect(hasTenantBoundedAdjustmentScan(nodes)).toBe(false);
    expect(hasSelectiveAdjustmentProbe(nodes)).toBe(false);
    expect(seqScansOfAdjustments(nodes)).toHaveLength(1);
  });
});
