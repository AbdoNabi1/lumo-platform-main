import { resolveStockRow } from "./resolve-stock-row";

/**
 * Plain facts about one physical stock row, taken from an immutable pre-mutation snapshot. Nothing here changes
 * while a fulfilment is being committed, so consuming one row can never make another line resolve differently.
 */
export interface CommitRowFacts {
  readonly itemId: string;
  readonly warehouseId: string;
  readonly variantRef: string | null;
  /** This order's reservation on the row (`reference === orderRef`), if it still exists. */
  readonly reservation: { readonly id: string; readonly quantity: number } | null;
  /** The ledger already holds an `order_shipment` row of THIS fulfilment for the row. */
  readonly committedHere: boolean;
}

/** What the resolver needs to know about a source line. */
export interface CommitTargetLine {
  readonly productId: string;
  /** The effective variant (from the validated order line); absent for old rows with no resolvable variant. */
  readonly variantId?: string;
}

/** One order line's authoritative identity (its snapshot product / variant). */
export interface OrderLineIdentity {
  readonly productId: string;
  readonly variantId: string | null;
}

export type CommitTargetResolution =
  | { readonly kind: "target"; readonly row: CommitRowFacts }
  | { readonly kind: "unresolved"; readonly reason: "not_reserved" | "ambiguous_variant" };

function qualifies(row: CommitRowFacts): boolean {
  return row.reservation !== null || row.committedHere;
}

/**
 * Resolves one source line to AT MOST ONE physical stock row (R4). `rows` are every row of the line's product.
 *
 * - Variant line: per warehouse, `resolveStockRow` selects the ONLY candidate (exact variant row, else the sole legacy
 *   row). If that row neither holds this order's reservation nor was already committed for this fulfilment, the
 *   warehouse yields nothing — never a fall-through to a shadowed legacy row. No qualifying warehouse → `not_reserved`;
 *   one → the target; several → `ambiguous_variant` (a quantity is never multiplied over locations).
 * - Variant-less line: every qualifying row of the product is a candidate (none → `not_reserved`, several →
 *   `ambiguous_variant`). A single candidate is accepted ONLY when the order has exactly one line identity for the
 *   product, so an untracked / oversold sibling variant cannot be mistaken for the tracked one; several identities, or
 *   a product absent from `identities`, are `ambiguous_variant`.
 */
export function resolveCommitTarget(
  line: CommitTargetLine,
  rows: readonly CommitRowFacts[],
  identities: readonly OrderLineIdentity[] | undefined,
): CommitTargetResolution {
  if (line.variantId !== undefined) {
    const warehouses = [...new Set(rows.map((row) => row.warehouseId))].sort();
    const candidates: CommitRowFacts[] = [];
    for (const warehouseId of warehouses) {
      const selected = resolveStockRow(
        rows.filter((row) => row.warehouseId === warehouseId),
        line.variantId,
      );
      if (selected !== null && qualifies(selected)) candidates.push(selected);
    }
    return fromCandidates(candidates);
  }

  const candidates = rows.filter(qualifies);
  const resolved = fromCandidates(candidates);
  if (resolved.kind !== "target") return resolved;
  const own = (identities ?? []).filter((identity) => identity.productId === line.productId);
  const [identity] = own;
  if (own.length !== 1 || identity === undefined) {
    return { kind: "unresolved", reason: "ambiguous_variant" };
  }
  // The sole identity must not name a different variant than the row that would be debited.
  if (
    identity.variantId !== null &&
    resolved.row.variantRef !== null &&
    identity.variantId !== resolved.row.variantRef
  ) {
    return { kind: "unresolved", reason: "ambiguous_variant" };
  }
  return resolved;
}

function fromCandidates(candidates: readonly CommitRowFacts[]): CommitTargetResolution {
  const [only] = candidates;
  if (only === undefined) return { kind: "unresolved", reason: "not_reserved" };
  if (candidates.length > 1) return { kind: "unresolved", reason: "ambiguous_variant" };
  return { kind: "target", row: only };
}
