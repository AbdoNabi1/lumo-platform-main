import type { ReturnRequest } from "./return-request";

/**
 * What the capacity rule needs of an order line. Structurally a subset of the application's `ReturnOrderLine`
 * (declared here too so the domain imports nothing from the application layer).
 */
export interface CapacityOrderLine {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly quantity: number;
}
export interface CapacityOrder {
  readonly lines: readonly CapacityOrderLine[];
}

export interface ReturnableLine {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly ordered: number;
  /** Units already claimed by returns that still consume capacity (every matching entry counts). */
  readonly committed: number;
  /** 0 when `blocked`. */
  readonly available: number;
  readonly blocked: boolean;
}

export type ReviewReasonCode =
  | "MALFORMED_REF"
  | "UNKNOWN_LINE"
  | "PRODUCT_MISMATCH"
  | "VARIANT_MISMATCH"
  | "BAD_QUANTITY"
  | "DUPLICATE_ENTRY_OVERCOMMIT"
  | "OVERCOMMITTED"
  | "CONTRADICTORY_STATUS"
  /** T2b: a line whose stored inspection history is ambiguous (duplicates, disagreement, a wrong recorded quantity). */
  | "INSPECTION_AMBIGUOUS"
  /** T2b: a pre-wave `source:callbackId` attempt with several valid splits: equality with a request can never be inferred. */
  | "LEGACY_CALLBACK_AMBIGUOUS"
  /** A stored row that cannot be hydrated at all: listed, never guessed at, never silently omitted. */
  | "MALFORMED_ROW"
  /** A stock decision named a return that is not among the order's returns. */
  | "TARGET_MISSING";

export interface ReviewReason {
  readonly code: ReviewReasonCode;
  readonly returnId: string;
  readonly orderItemRef?: string;
}

export interface ReturnCapacity {
  readonly lines: readonly ReturnableLine[];
  readonly reviewReasons: readonly ReviewReason[];
  /** Some stored entry cannot be attributed to any line (or a row cannot be read): every line is blocked. */
  readonly orderBlocked: boolean;
}

/** A stored return row that could not be hydrated: only what the row itself names, no guessed facts. */
export interface UnreadableReturn {
  readonly returnId: string;
  readonly orderRef: string;
}

export type CapacityClass = "consumes" | "releases" | "contradictory";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Lowercases a UUID-shaped ref; any other text is returned unchanged (never cast to a uuid). */
export function canonicalRef(ref: string): string {
  return UUID.test(ref) ? ref.toLowerCase() : ref;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function hasRejectionEvidence(rr: ReturnRequest): boolean {
  return (
    rr.approval?.approved === false ||
    // the stored decision is opaque in T2a: the PRESENCE of a `reject` key is not an affirmative rejection
    rr.attempts.some((a) => a.kind === "accept" && a.outcome === "failed")
  );
}

function hasAcceptanceEvidence(rr: ReturnRequest): boolean {
  return (
    rr.attempts.some(
      (a) => a.kind === "resolution" || (a.kind === "accept" && a.outcome === "succeeded"),
    ) ||
    rr.refundDecision !== undefined ||
    rr.items.some((item) => item.disposition !== undefined) ||
    "accept" in rr.storedDecision
  );
}

/**
 * Whether a return still claims units of its order's lines.
 *
 * - every status consumes, EXCEPT `rejected` and `items_rejected` (release) and `closed` carrying AFFIRMATIVE rejection
 *   evidence (approval `approved === false`, a failed accept attempt; never an opaque stored-decision key) and NO acceptance/resolution evidence (release);
 * - an accepted/resolved `closed` return (acceptance evidence, no rejection) is an ordinary closed return: it consumes;
 * - a `closed` return with no evidence either way is unknown: it consumes (conservative);
 * - a `rejected`/`items_rejected`/`closed` return that carries BOTH rejection and acceptance/resolution evidence, or a
 *   rejected status with acceptance evidence, is contradictory: it consumes AND blocks every line it touches.
 */
export function capacityClassOf(rr: ReturnRequest): CapacityClass {
  const status = rr.status.value;
  const accepted = hasAcceptanceEvidence(rr);
  if (status === "rejected" || status === "items_rejected") {
    return accepted ? "contradictory" : "releases";
  }
  if (status === "closed") {
    if (!hasRejectionEvidence(rr)) return "consumes";
    return accepted ? "contradictory" : "releases";
  }
  return "consumes";
}

export interface ComputeCapacityOptions {
  /** A return that must not count (its own units): used where the caller adds them back itself. */
  readonly excludeReturnId?: string;
  /** Stored rows that could not be read; each blocks the whole order (their claims are unknown). */
  readonly unreadable?: readonly UnreadableReturn[];
}

/**
 * The one capacity rule behind create, the plural read and (self-inclusive, see {@link assessStockDecisionCapacity})
 * every stock decision. Pure. Never rewrites history.
 *
 * Per consuming/contradictory return, per stored entry: the ref is canonicalized (case-insensitive UUID); an entry
 * naming no line of this order cannot be attributed, so the ORDER is blocked (its read is not); a product or variant
 * that disagrees with the order line, a non-positive-safe-integer quantity, a contradictory status, duplicate entries
 * that alone exceed the ordered quantity, and `committed > ordered` each block the affected line.
 */
export function computeReturnCapacity(
  order: CapacityOrder,
  returns: readonly ReturnRequest[],
  options: ComputeCapacityOptions = {},
): ReturnCapacity {
  const excluded =
    options.excludeReturnId === undefined ? undefined : canonicalRef(options.excludeReturnId);
  const reasons: ReviewReason[] = [];
  let orderBlocked = false;

  const state = new Map<
    string,
    { line: CapacityOrderLine; committed: number; blocked: boolean; claimers: Set<string> }
  >();
  for (const line of order.lines) {
    state.set(canonicalRef(line.orderItemRef), {
      line,
      committed: 0,
      blocked: false,
      claimers: new Set(),
    });
  }

  for (const unreadable of options.unreadable ?? []) {
    if (excluded !== undefined && canonicalRef(unreadable.returnId) === excluded) continue;
    orderBlocked = true;
    reasons.push({ code: "MALFORMED_ROW", returnId: unreadable.returnId });
  }

  const seen = new Set<string>();
  for (const rr of returns) {
    const returnId = rr.id.toString();
    if (seen.has(returnId)) continue; // a return is counted exactly once, whatever the caller handed in
    seen.add(returnId);
    if (excluded !== undefined && canonicalRef(returnId) === excluded) continue;
    const klass = capacityClassOf(rr);
    if (klass === "releases") continue;

    const perReturn = new Map<string, number>();
    for (const item of rr.items) {
      const ref = canonicalRef(item.orderItemRef);
      const entry = state.get(ref);
      if (entry === undefined) {
        orderBlocked = true;
        reasons.push({
          code: UUID.test(item.orderItemRef) ? "UNKNOWN_LINE" : "MALFORMED_REF",
          returnId,
          orderItemRef: item.orderItemRef,
        });
        continue;
      }
      const block = (code: ReviewReasonCode): void => {
        entry.blocked = true;
        reasons.push({ code, returnId, orderItemRef: ref });
      };
      if (klass === "contradictory") block("CONTRADICTORY_STATUS");
      if (item.productRef.value !== entry.line.productRef) block("PRODUCT_MISMATCH");
      if (item.variantRef !== null && item.variantRef !== entry.line.variantRef)
        block("VARIANT_MISMATCH");
      if (!isPositiveSafeInteger(item.quantity)) {
        block("BAD_QUANTITY");
        continue; // an unusable quantity cannot be summed
      }
      entry.committed += item.quantity;
      entry.claimers.add(returnId);
      perReturn.set(ref, (perReturn.get(ref) ?? 0) + item.quantity);
    }
    // duplicate entries of one line inside ONE return that together exceed what was ordered
    const dupCount = new Map<string, number>();
    for (const item of rr.items) {
      const ref = canonicalRef(item.orderItemRef);
      dupCount.set(ref, (dupCount.get(ref) ?? 0) + 1);
    }
    for (const [ref, claimed] of perReturn) {
      const entry = state.get(ref);
      if (entry !== undefined && (dupCount.get(ref) ?? 0) > 1 && claimed > entry.line.quantity) {
        entry.blocked = true;
        reasons.push({ code: "DUPLICATE_ENTRY_OVERCOMMIT", returnId, orderItemRef: ref });
      }
    }
  }

  const lines: ReturnableLine[] = [];
  for (const [ref, entry] of state) {
    if (entry.committed > entry.line.quantity) {
      entry.blocked = true;
      for (const claimer of entry.claimers) {
        reasons.push({ code: "OVERCOMMITTED", returnId: claimer, orderItemRef: ref });
      }
    }
    const blocked = entry.blocked || orderBlocked;
    lines.push({
      orderItemRef: ref,
      productRef: entry.line.productRef,
      variantRef: entry.line.variantRef,
      ordered: entry.line.quantity,
      committed: entry.committed,
      available: blocked ? 0 : Math.max(0, entry.line.quantity - entry.committed),
      blocked,
    });
  }
  return { lines, reviewReasons: reasons, orderBlocked };
}

export interface StockDecisionAssessment {
  readonly allowed: boolean;
  readonly capacity: ReturnCapacity;
  /** The reasons that touch the target (order-wide ones included); empty when allowed. */
  readonly reasons: readonly ReviewReason[];
}

/**
 * SELF-INCLUSIVE mode for a new stock decision (T3 calls it; T2a ships and tests the mode, no accept path): the
 * target return is counted EXACTLY ONCE together with every other return of the order, and the decision is refused
 * for an order-wide block or a block on any line the target touches. A self-excluded list tested only for `blocked`
 * would let "ordered 2, another return holds 1, target holds 2" through; counting self catches it as OVERCOMMITTED.
 */
export function assessStockDecisionCapacity(
  order: CapacityOrder,
  returns: readonly ReturnRequest[],
  targetReturnId: string,
  options: Pick<ComputeCapacityOptions, "unreadable"> = {},
): StockDecisionAssessment {
  const targetId = canonicalRef(targetReturnId);
  const target = returns.find((rr) => canonicalRef(rr.id.toString()) === targetId);
  const capacity = computeReturnCapacity(order, returns, { unreadable: options.unreadable });
  if (target === undefined) {
    return {
      allowed: false,
      capacity,
      reasons: [{ code: "TARGET_MISSING", returnId: targetReturnId }],
    };
  }
  const touched = new Set(target.items.map((item) => canonicalRef(item.orderItemRef)));
  const reasons = capacity.reviewReasons.filter(
    (reason) =>
      capacity.orderBlocked ||
      canonicalRef(reason.returnId) === targetId ||
      (reason.orderItemRef !== undefined && touched.has(canonicalRef(reason.orderItemRef))),
  );
  const lineBlocked = capacity.lines.some((line) => line.blocked && touched.has(line.orderItemRef));
  const targetClass = capacityClassOf(target);
  const allowed = !capacity.orderBlocked && !lineBlocked && targetClass === "consumes";
  return {
    allowed,
    capacity,
    reasons: allowed
      ? []
      : reasons.length > 0
        ? reasons
        : [{ code: "CONTRADICTORY_STATUS", returnId: target.id.toString() }],
  };
}
