import type { RestockCandidate, RestockReviewReason } from "./restock-errors";
import { STOCK_QUANTITY_MAX } from "./stock-adjustment";

/**
 * Pure planner of the restock of a return or a refund (no I/O): which physical row takes back how many units of each returned line.
 * Everything it knows comes from the ORDER LEDGER (`order_shipment`, `order_return` and `order_refund` rows of one order), the
 * pre-allocation snapshot of the physical rows and the order's line identities, so a restock can never put more
 * units back than the order took out of that exact pool, never borrows a sibling variant's units, never reroutes a
 * stale warehouse choice and refuses (instead of guessing) whenever the identity of the implicated physical row is
 * not proven across ALL of the order's movements (R2.2).
 *
 * Rules R1–R9 are those of the T1b contract (A2 §2.10):
 *  - R1 pool = order × product × proven non-null effective variant × physical item; remaining = shipped − restocked.
 *  - R2 second absolute ceiling per (order, item) across ALL movements; effective remaining = min(pool, ceiling);
 *    a negative balance is `inconsistent_balances`.
 *  - R3 a variant never borrows a sibling's units.
 *  - R4/R5 a null ledger variant joins a pool only for an unambiguous legacy row; a line with no variant is unproven
 *    unless the order's sole identity for the product names one.
 *  - R6 row checks (missing item, product, warehouse, conflicting variant) and `return_already_ledgered`.
 *  - R7 candidates are measured once on the snapshot; an explicit choice must be a candidate, never rerouted.
 *  - R8 allocation in persisted line order against a decrementing in-memory cap per item; never spills over.
 *  - R9 one (product, variant) per item group (structural: an item has exactly one proven effective variant).
 */

export interface RestockLineRequest {
  /** Canonical lowercase orderItemRef UUID (identity of the persisted return line). */
  readonly lineRef: string;
  readonly productId: string;
  /** The order-line snapshot variant copied into the return line; null ⇒ the planner decides (usually unproven). */
  readonly variantId: string | null;
  /** Positive integer ≤ STOCK_QUANTITY_MAX. */
  readonly quantity: number;
  /** The staff-chosen physical row, or null = "the sole eligible candidate". */
  readonly itemId: string | null;
}

export interface RestockLedgerFact {
  readonly itemId: string;
  readonly kind: "order_shipment" | "order_return" | "order_refund";
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly warehouseId: string;
  /** Negative for a shipment, positive for units given back. */
  readonly delta: number;
  readonly returnRequestId: string | null;
  readonly refundRequestId?: string | null;
}

export interface RestockRowFact {
  readonly itemId: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly warehouseId: string;
  readonly onHand: number;
  readonly reserved: number;
}

export interface RestockPlanInput {
  readonly ledger: readonly RestockLedgerFact[];
  readonly rows: readonly RestockRowFact[];
  /** Every line of the locked order (the legacy-null rule needs the whole set). */
  readonly orderLineIdentities: readonly {
    readonly productId: string;
    readonly variantId: string | null;
  }[];
  readonly lines: readonly RestockLineRequest[];
  /** What puts the units back: a return, or a refund. Neither for a read-only snapshot. */
  readonly returnRequestId?: string | undefined;
  readonly refundRequestId?: string | undefined;
}

export type RestockLinePlan =
  | {
      readonly kind: "planned";
      readonly lineRef: string;
      readonly itemId: string;
      readonly warehouseId: string;
      readonly requested: number;
      /** ≥ 1; < requested ⇒ capped. */
      readonly applied: number;
    }
  | {
      /** The proven deduction is exhausted: outcome "capped", applied 0. */
      readonly kind: "capped_zero";
      readonly lineRef: string;
      readonly requested: number;
      readonly itemId: string | null;
    }
  | { readonly kind: "no_recorded_deduction"; readonly lineRef: string; readonly requested: number }
  | {
      readonly kind: "location_required";
      readonly lineRef: string;
      readonly candidates: readonly RestockCandidate[];
    }
  | {
      readonly kind: "review_required";
      readonly lineRef: string;
      readonly reason: RestockReviewReason;
    };

export interface RestockPlan {
  /** One entry per input line, in input order. */
  readonly lines: readonly RestockLinePlan[];
  /** One entry per item that takes units back, ascending itemId, quantity ≥ 1. */
  readonly groups: readonly {
    readonly itemId: string;
    readonly quantity: number;
    readonly variantRef: string | null;
  }[];
}

interface ItemEvaluation {
  readonly itemId: string;
  /** Why this item's identity or balances cannot be trusted; null = trusted. */
  readonly problem: RestockReviewReason | null;
  /** The proven effective variant; null = not proven. */
  readonly variant: string | null;
  readonly warehouseId: string;
  /** min(pool remaining, absolute ceiling). */
  readonly remaining: number;
}

const sum = (values: readonly number[]): number =>
  values.reduce((total, value) => total + value, 0);

/** The order's single distinct variant for the product (possibly null), or `undefined` when none/several. */
function soleOrderVariant(
  identities: RestockPlanInput["orderLineIdentities"],
  productId: string,
): string | null | undefined {
  const variants = new Set(
    identities.filter((identity) => identity.productId === productId).map((i) => i.variantId),
  );
  if (variants.size !== 1) return undefined;
  const [only] = [...variants];
  return only ?? null;
}

function evaluateItem(
  itemId: string,
  productId: string,
  facts: readonly RestockLedgerFact[],
  row: RestockRowFact | undefined,
  identities: RestockPlanInput["orderLineIdentities"],
): ItemEvaluation {
  const refused = (problem: RestockReviewReason): ItemEvaluation => ({
    itemId,
    problem,
    variant: null,
    warehouseId: row?.warehouseId ?? facts[0]?.warehouseId ?? "",
    remaining: 0,
  });
  if (row === undefined) return refused("item_missing");
  // Identity across ALL movements of the item, before anything is sliced by variant (R2.2).
  if (new Set([...facts.map((fact) => fact.productRef), row.productRef]).size > 1) {
    return refused("product_mismatch");
  }
  if (new Set([...facts.map((fact) => fact.warehouseId), row.warehouseId]).size > 1) {
    return refused("warehouse_mismatch");
  }
  // Variant evidence, by kind. Only SHIPMENT facts are evidence of which variant the deduction came from: a prior
  // `order_return` or `order_refund` is derived from an earlier plan and never proves anything (R2.2).
  const nonNull = (values: readonly (string | null)[]): Set<string> =>
    new Set(values.filter((value): value is string => value !== null));
  const shipments = facts.filter((fact) => fact.kind === "order_shipment");
  const shipmentVariants = nonNull(shipments.map((fact) => fact.variantRef));
  if (shipmentVariants.size > 1 || nonNull(facts.map((fact) => fact.variantRef)).size > 1) {
    return refused("mixed_variant_identity");
  }
  const [evidence] = [...shipmentVariants];
  const shipmentHasNull = shipments.some((fact) => fact.variantRef === null);
  const anyNull = facts.some((fact) => fact.variantRef === null);

  let variant: string | null;
  if (row.variantRef !== null) {
    // Any non-null variant anywhere in the item's movements must be the row's own.
    if (nonNull(facts.map((fact) => fact.variantRef)).size > 0) {
      const [seen] = [...nonNull(facts.map((fact) => fact.variantRef))];
      if (seen !== row.variantRef) return refused("conflicting_variant");
    }
    // A null shipment fact can never ride a physical row that carries a variant (R4: legacy rows are null rows).
    if (shipmentHasNull) {
      return refused(evidence !== undefined ? "mixed_variant_identity" : "variant_unproven");
    }
    variant = row.variantRef;
  } else if (evidence !== undefined) {
    // Legacy null physical row with AFFIRMATIVE matching non-null shipment evidence on this very item. Null facts
    // beside it join the pool only when the order has exactly ONE identity for the product and it is that variant (R4).
    if (anyNull && soleOrderVariant(identities, productId) !== evidence) {
      return refused("mixed_variant_identity");
    }
    variant = evidence;
  } else {
    // No affirmative shipment evidence: null-only history, or none at all. Neither the order's identity nor a prior
    // return supplies it, so the variant stays unproven (a line on this product is refused as `variant_unproven`).
    variant = null;
  }

  const shipped = sum(
    facts.filter((fact) => fact.kind === "order_shipment").map((fact) => -fact.delta),
  );
  const returned = sum(
    facts.filter((fact) => fact.kind !== "order_shipment").map((fact) => fact.delta),
  );
  const ceiling = shipped - returned;
  // Shipments carry −q and returns +q, so Σ −delta over the pool is exactly shipped − restocked of the pool.
  const pool = sum(
    facts.filter((fact) => (fact.variantRef ?? variant) === variant).map((fact) => -fact.delta),
  );
  if (ceiling < 0 || pool < 0) {
    // keeps the proven variant so only the lines that could feed from this pool are blocked
    return { ...refused("inconsistent_balances"), variant };
  }
  return {
    itemId,
    problem: null,
    variant,
    warehouseId: row.warehouseId,
    remaining: Math.min(pool, ceiling),
  };
}

/** What the planner knows about the pools a line could draw from, BEFORE anything is allocated or chosen. */
type PoolResolution =
  | { readonly refused: RestockReviewReason }
  | {
      readonly refused: null;
      readonly pools: readonly ItemEvaluation[];
      readonly candidates: readonly RestockCandidate[];
    };

interface PoolContext {
  readonly rowById: ReadonlyMap<string, RestockRowFact>;
  readonly evaluationsOf: (productId: string) => readonly ItemEvaluation[];
  readonly resolve: (line: RestockLineRequest) => PoolResolution;
}

/**
 * The identity checks and the pre-allocation candidates of a line, shared by the plan and by the read-only snapshot so
 * the preview can never describe a pool the real allocation would treat differently.
 */
function createPoolContext(input: RestockPlanInput): PoolContext {
  const { ledger, rows, orderLineIdentities } = input;
  const returnId = input.returnRequestId?.toLowerCase();
  const refundId = input.refundRequestId?.toLowerCase();

  const ledgerByItem = new Map<string, RestockLedgerFact[]>();
  for (const fact of ledger) {
    const facts = ledgerByItem.get(fact.itemId) ?? [];
    facts.push(fact);
    ledgerByItem.set(fact.itemId, facts);
  }
  const rowById = new Map(rows.map((row) => [row.itemId, row]));
  const alreadyLedgered = ledger.some(
    (fact) =>
      (fact.kind === "order_return" &&
        returnId !== undefined &&
        fact.returnRequestId?.toLowerCase() === returnId) ||
      (fact.kind === "order_refund" &&
        refundId !== undefined &&
        fact.refundRequestId?.toLowerCase() === refundId),
  );

  // Item evaluations per product, once, ascending itemId. An item is implicated by a product when any of its ledger
  // rows names that product.
  const evaluations = new Map<string, readonly ItemEvaluation[]>();
  const evaluationsOf = (productId: string): readonly ItemEvaluation[] => {
    const cached = evaluations.get(productId);
    if (cached !== undefined) return cached;
    const evaluated = [...ledgerByItem.entries()]
      .filter(([, facts]) => facts.some((fact) => fact.productRef === productId))
      .map(([itemId, facts]) =>
        evaluateItem(itemId, productId, facts, rowById.get(itemId), orderLineIdentities),
      )
      .sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
    evaluations.set(productId, evaluated);
    return evaluated;
  };

  const resolve = (line: RestockLineRequest): PoolResolution => {
    if (alreadyLedgered) return { refused: "return_already_ledgered" };

    const items = evaluationsOf(line.productId);
    const lineVariant =
      line.variantId ?? soleOrderVariant(orderLineIdentities, line.productId) ?? null;

    // A problem with the identity of an implicated item blocks every line of the product (fail closed); a balance
    // problem blocks the lines that could feed from that item's pool.
    const blocking = items.find(
      (item) =>
        item.problem !== null &&
        (item.problem !== "inconsistent_balances" ||
          lineVariant === null ||
          item.variant === null ||
          item.variant === lineVariant),
    );
    if (blocking?.problem != null) return { refused: blocking.problem };
    if (lineVariant === null) return { refused: "variant_unproven" };
    // An implicated item whose variant is unproven could be feeding this very pool: unknown blocks.
    if (items.some((item) => item.variant === null)) return { refused: "variant_unproven" };

    const pools = items.filter((item) => item.variant === lineVariant);
    // Positive pre-allocation candidates, computed AFTER the identity checks and BEFORE anything is allocated.
    const candidates: RestockCandidate[] = pools
      .filter((item) => item.remaining > 0)
      .map((item) => ({
        itemId: item.itemId,
        warehouseId: item.warehouseId,
        remaining: item.remaining,
      }));
    return { refused: null, pools, candidates };
  };

  return { rowById, evaluationsOf, resolve };
}

export type RestockPoolState = "eligible" | "exhausted" | "absent" | "review";

export interface RestockPoolSnapshotLine {
  readonly lineRef: string;
  /** `eligible`: at least one candidate. `exhausted`: pools exist but nothing is left. `absent`: no pool at all. */
  readonly poolState: RestockPoolState;
  /** Every item with units left for the line, ascending itemId, measured BEFORE any allocation. */
  readonly candidates: readonly RestockCandidate[];
  /** Why the line cannot be planned automatically (only for `review`). */
  readonly reason?: RestockReviewReason;
}

/**
 * Read-only preview of the planner's own pool resolution per line (R7's candidates, computed once on the snapshot):
 * what a staff member needs to see before an irreversible acceptance. It reuses the planner's identity checks, ignores
 * the line's explicit item (a choice is not a fact about the pools) and allocates nothing, so two lines drawing from the
 * same unit both show it; the shared decrementing balance is the client's to recompute.
 */
export function snapshotRestockPools(input: RestockPlanInput): readonly RestockPoolSnapshotLine[] {
  const context = createPoolContext(input);
  return input.lines.map((line): RestockPoolSnapshotLine => {
    const resolved = context.resolve(line);
    if (resolved.refused !== null) {
      return {
        lineRef: line.lineRef,
        poolState: "review",
        candidates: [],
        reason: resolved.refused,
      };
    }
    if (resolved.pools.length === 0) {
      return { lineRef: line.lineRef, poolState: "absent", candidates: [] };
    }
    return {
      lineRef: line.lineRef,
      poolState: resolved.candidates.length > 0 ? "eligible" : "exhausted",
      candidates: resolved.candidates,
    };
  });
}

export function planOrderRestock(input: RestockPlanInput): RestockPlan {
  const { lines } = input;
  const { rowById, evaluationsOf, resolve } = createPoolContext(input);

  interface Selected {
    readonly kind: "selected";
    readonly itemId: string;
  }
  type Decision = Exclude<RestockLinePlan, { kind: "planned" }> | Selected;

  const decide = (line: RestockLineRequest): Decision => {
    const resolved = resolve(line);
    if (resolved.refused !== null) {
      return { kind: "review_required", lineRef: line.lineRef, reason: resolved.refused };
    }
    const { pools, candidates } = resolved;
    // A stale or foreign staff choice is never honoured and never defaulted: every non-null choice outside the
    // candidates is `location_required` with the refreshed list, including an EMPTY one (B4, R7, blocker 2). A selection
    // that was valid at the snapshot but is exhausted by an earlier line of THIS allocation stays `capped_zero` below.
    if (line.itemId !== null) {
      return candidates.some((candidate) => candidate.itemId === line.itemId)
        ? { kind: "selected", itemId: line.itemId }
        : { kind: "location_required", lineRef: line.lineRef, candidates };
    }
    // Only an OMITTED choice defaults, and only here may "absent" and "exhausted" be answered.
    if (pools.length === 0) {
      return { kind: "no_recorded_deduction", lineRef: line.lineRef, requested: line.quantity };
    }
    const [sole] = candidates;
    if (candidates.length === 1 && sole !== undefined) {
      return { kind: "selected", itemId: sole.itemId };
    }
    if (candidates.length > 1) {
      return { kind: "location_required", lineRef: line.lineRef, candidates };
    }
    return {
      kind: "capped_zero",
      lineRef: line.lineRef,
      requested: line.quantity,
      itemId: pools.length === 1 ? (pools[0]?.itemId ?? null) : null,
    };
  };

  // Allocation in persisted line order against one decrementing cap per item.
  const caps = new Map<string, number>();
  const variantOf = new Map<string, string | null>();
  for (const line of lines) {
    for (const item of evaluationsOf(line.productId)) {
      if (item.problem === null && !caps.has(item.itemId)) {
        caps.set(item.itemId, item.remaining);
        variantOf.set(item.itemId, item.variant);
      }
    }
  }
  const quantities = new Map<string, number>();
  let planned: RestockLinePlan[] = lines.map((line): RestockLinePlan => {
    const decision = decide(line);
    if (decision.kind !== "selected") return decision;
    const cap = caps.get(decision.itemId) ?? 0;
    const applied = Math.min(line.quantity, cap);
    if (applied < 1) {
      return {
        kind: "capped_zero",
        lineRef: line.lineRef,
        requested: line.quantity,
        itemId: decision.itemId,
      };
    }
    caps.set(decision.itemId, cap - applied);
    quantities.set(decision.itemId, (quantities.get(decision.itemId) ?? 0) + applied);
    const row = rowById.get(decision.itemId);
    return {
      kind: "planned",
      lineRef: line.lineRef,
      itemId: decision.itemId,
      warehouseId: row?.warehouseId ?? "",
      requested: line.quantity,
      applied,
    };
  });

  // The ceiling of the row itself: a group that would push onHand above the supported maximum is refused.
  const overflowing = new Set(
    [...quantities.entries()]
      .filter(
        ([itemId, quantity]) => (rowById.get(itemId)?.onHand ?? 0) + quantity > STOCK_QUANTITY_MAX,
      )
      .map(([itemId]) => itemId),
  );
  if (overflowing.size > 0) {
    planned = planned.map((entry): RestockLinePlan =>
      entry.kind === "planned" && overflowing.has(entry.itemId)
        ? { kind: "review_required", lineRef: entry.lineRef, reason: "quantity_overflow" }
        : entry,
    );
  }

  const groups = [...quantities.entries()]
    .filter(([itemId]) => !overflowing.has(itemId))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([itemId, quantity]) => ({
      itemId,
      quantity,
      variantRef: variantOf.get(itemId) ?? null,
    }));
  return { lines: planned, groups };
}
