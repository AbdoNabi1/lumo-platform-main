import { acceptSummary, canSubmitAccept } from "@/lib/returns/accept-summary";
import { canonicalRef } from "@/lib/returns/check";
import type {
  ReturnDispositionValue,
  ReturnLineDto,
  ReturnV2Dto,
  RestockCandidateDto,
} from "@/lib/returns/list-dto";
import type { PendingAcceptLine } from "@/lib/returns/pending-operation";

/**
 * Wave 3b-1b-3 — what an accept may offer, as the server judges it (`services/returns/src/domain/return-request.ts`,
 * `validateAcceptance`, :682-762): every line needs a `full` inspection whatever is chosen for it (:733-735); a restock
 * also needs a manual receipt (:731-732) and a passed inspection (:746-758). Client-safe.
 */

/** Why a line cannot be restocked; `null` when it can. */
export type RestockBlock = "capacity" | "failed" | "receipt" | "unavailable" | "pending" | "review";

/** What the order and its list say of this return's lines, which the return itself does not carry. */
export interface OrderFacts {
  /** Capacity of one of its lines, or of the whole order, needs a manual review: the server refuses any restock. */
  readonly capacityBlocked: boolean;
  /** A line is not on the order, or names another product or variant than the order's line. */
  readonly lineMismatch: boolean;
}

/**
 * The server refuses a fresh accept of this return whatever is chosen (`accept-items.use-case.ts` :177-195, :216-249).
 * What the list does not project, a stored reject key or a failed attempt, stays the server's own check.
 */
export function acceptWithheld(returnRequest: ReturnV2Dto, facts: OrderFacts): boolean {
  return returnRequest.approved === false || returnRequest.rejection !== null || facts.lineMismatch;
}

export interface DraftLine {
  readonly disposition: ReturnDispositionValue | "";
  /** The stock row that was on screen for this restock; kept until it is gone. */
  readonly itemId: string | null;
  /** The row that was chosen disappeared: the line is asked about again. */
  readonly gone?: true;
}

export type AcceptDraft = Readonly<Record<string, DraftLine | undefined>>;

export const sameRow = (a: string, b: string) => canonicalRef(a) === canonicalRef(b);

/** The line's preview entry, or nothing while the preview cannot be read. */
function previewOf(returnRequest: ReturnV2Dto, ref: string) {
  const preview = returnRequest.acceptPreview;
  if (preview === undefined || !("lines" in preview)) return undefined;
  return preview.lines.find((entry) => sameRow(entry.orderItemRef, ref));
}

export function rowsOf(returnRequest: ReturnV2Dto, ref: string): readonly RestockCandidateDto[] {
  return previewOf(returnRequest, ref)?.candidates ?? [];
}

export function manualRestockOf(returnRequest: ReturnV2Dto, ref: string) {
  return previewOf(returnRequest, ref)?.manualReturnRestock;
}

export function restockBlock(
  returnRequest: ReturnV2Dto,
  line: ReturnLineDto,
  facts: OrderFacts,
): RestockBlock | null {
  if (facts.capacityBlocked) return "capacity";
  if (line.inspection?.state === "full" && line.inspection.passed !== true) return "failed";
  if (returnRequest.receipt?.kind !== "manual") return "receipt";
  // the summary's own reading of the preview, asked as if the line were restocked
  const [probe] = acceptSummary([line], previewFor(returnRequest, line), {
    [line.orderItemRef]: { disposition: "restock", itemId: null },
  });
  const state = probe?.state;
  return state === "unavailable" || state === "pending" || state === "review" ? state : null;
}

/** The preview narrowed to one line, so it can be read alone. */
function previewFor(returnRequest: ReturnV2Dto, line: ReturnLineDto) {
  const entry = previewOf(returnRequest, line.orderItemRef);
  return entry === undefined ? undefined : { lines: [entry] };
}

/** Whether this line's inspection control is on its card: what offers it and what links to it ask the same. */
export function inspectable(returnRequest: ReturnV2Dto, line: ReturnLineDto): boolean {
  const { status, inspectionReview } = returnRequest;
  return (
    !inspectionReview &&
    (status === "package_received" || status === "inspection_completed") &&
    (line.inspection === null || line.inspection.state === "legacy")
  );
}

/** The lines the server would refuse for want of inspection evidence. */
export function inspectionGaps(returnRequest: ReturnV2Dto) {
  return returnRequest.items.flatMap((line) => {
    const state = line.inspection?.state;
    if (state === "full") return [];
    const gap = state === "legacy" ? "again" : state === "review" ? "review" : "missing";
    return [{ line, gap } as const];
  });
}

/**
 * The draft against what is on screen now: a restock that is no longer offered, or whose row is gone, is unchosen again
 * (never moved to another row), and the only row of a restock is pinned as soon as it is shown. The same object when
 * nothing changes.
 */
export function settleDraft(
  returnRequest: ReturnV2Dto,
  draft: AcceptDraft,
  facts: OrderFacts,
): AcceptDraft {
  const changed: Record<string, DraftLine> = {};
  for (const line of returnRequest.items) {
    const chosen = draft[line.orderItemRef];
    if (chosen?.disposition !== "restock") continue;
    const rows = rowsOf(returnRequest, line.orderItemRef);
    const { itemId } = chosen;
    if (restockBlock(returnRequest, line, facts) !== null) {
      changed[line.orderItemRef] = { disposition: "", itemId: null };
    } else if (itemId !== null && !rows.some((row) => sameRow(row.itemId, itemId))) {
      changed[line.orderItemRef] = { disposition: "", itemId: null, gone: true };
    } else if (itemId === null && rows.length === 1) {
      changed[line.orderItemRef] = { ...chosen, itemId: rows[0]!.itemId };
    }
  }
  return Object.keys(changed).length === 0 ? draft : { ...draft, ...changed };
}

/** Would these choices be taken for this return as it now is? Asked before the slot is taken and before the post. */
export function acceptable(
  returnRequest: ReturnV2Dto,
  lines: readonly PendingAcceptLine[],
  facts: OrderFacts,
): boolean {
  const { items, status, inspectionReview, acceptPreview } = returnRequest;
  if (status !== "inspection_completed" || inspectionReview) return false;
  if (acceptWithheld(returnRequest, facts)) return false;
  if (inspectionGaps(returnRequest).length > 0 || lines.length !== items.length) return false;
  const chosen = new Map(lines.map((line) => [canonicalRef(line.ref), line]));
  const summary = acceptSummary(
    items,
    acceptPreview,
    Object.fromEntries(
      items.map((item) => [item.orderItemRef, chosen.get(canonicalRef(item.orderItemRef))]),
    ),
  );
  if (!canSubmitAccept(summary)) return false;
  return items.every((item, index) => {
    const line = chosen.get(canonicalRef(item.orderItemRef))!;
    if (line.disposition !== "restock") return true;
    const row = summary[index]!.itemId;
    // the row that would be used is the one that was confirmed
    const confirmed =
      row === null || line.itemId === null ? row === line.itemId : sameRow(row, line.itemId);
    return restockBlock(returnRequest, item, facts) === null && confirmed;
  });
}
