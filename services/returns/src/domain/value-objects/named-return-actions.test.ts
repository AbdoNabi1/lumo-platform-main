import { beforeEach, describe, expect, it } from "vitest";
import {
  namedActionForEdge,
  isGenericEdgeAllowed,
  NAMED_ACTION_BY_EDGE,
} from "./named-return-actions";
import { canTransitionReturn, type ReturnStatusValue } from "./return-status";

const ALL: readonly ReturnStatusValue[] = [
  "requested",
  "approved",
  "rejected",
  "rma_generated",
  "package_received",
  "inspection_completed",
  "items_accepted",
  "items_rejected",
  "refund_requested",
  "replacement_requested",
  "repair_requested",
  "closed",
];

describe("named return actions", () => {
  beforeEach(() => {
    expect.hasAssertions();
  });

  it("names every graph-valid edge except the five to closed", () => {
    for (const from of ALL) {
      for (const to of ALL) {
        if (!canTransitionReturn(from, to)) continue;
        if (to === "closed") {
          expect(namedActionForEdge(from, to), `${from}->${to}`).toBeUndefined();
          expect(isGenericEdgeAllowed(from, to)).toBe(true);
        } else {
          expect(namedActionForEdge(from, to), `${from}->${to}`).toBeDefined();
          expect(isGenericEdgeAllowed(from, to)).toBe(false);
        }
      }
    }
  });

  it("maps the edges to the documented route names", () => {
    expect(NAMED_ACTION_BY_EDGE).toEqual({
      "requested>approved": "decision",
      "requested>rejected": "decision",
      "approved>rma_generated": "rma",
      "rma_generated>package_received": "mark-received",
      "package_received>inspection_completed": "inspection",
      "inspection_completed>items_accepted": "accept-decision",
      "inspection_completed>items_rejected": "reject-items",
      "items_accepted>refund_requested": "resolution",
      "items_accepted>replacement_requested": "resolution",
      "items_accepted>repair_requested": "resolution",
    });
  });

  it("never allows an edge the graph itself forbids", () => {
    expect(isGenericEdgeAllowed("requested", "closed")).toBe(false);
    expect(isGenericEdgeAllowed("closed", "closed")).toBe(false);
    expect(namedActionForEdge("requested", "rma_generated")).toBeUndefined();
  });
});
