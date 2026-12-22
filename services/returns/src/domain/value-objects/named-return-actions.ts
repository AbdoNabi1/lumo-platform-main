import { canTransitionReturn, type ReturnStatusValue } from "./return-status";

/** The route/use case that alone may walk a graph-valid status edge (`USE_NAMED_ACTION` for anything generic). */
export type NamedReturnAction =
  | "decision"
  | "rma"
  | "mark-received"
  | "inspection"
  | "accept-decision"
  | "reject-items"
  | "resolution";

/**
 * Every graph-valid edge that is NOT a close, keyed `from>to`. A named edge carries evidence (a decision, a receipt, a
 * full inspection, a stock outcome) that a bare status change cannot supply, so the generic transition refuses it.
 */
export const NAMED_ACTION_BY_EDGE: Readonly<Record<string, NamedReturnAction>> = {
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
};

/** The named action that owns the edge, or `undefined` for a closing edge (or an edge the graph does not have). */
export function namedActionForEdge(
  from: ReturnStatusValue,
  to: ReturnStatusValue,
): NamedReturnAction | undefined {
  return NAMED_ACTION_BY_EDGE[`${from}>${to}`];
}

/** The generic transition may only close: a graph-valid edge to `closed`. */
export function isGenericEdgeAllowed(from: ReturnStatusValue, to: ReturnStatusValue): boolean {
  return to === "closed" && canTransitionReturn(from, to);
}
