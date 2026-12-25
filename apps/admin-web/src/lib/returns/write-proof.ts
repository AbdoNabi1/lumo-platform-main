import { canonicalRef, count, filled, flag, isRecord, uuid } from "./check";
import {
  selectOwnReturn,
  isReturnStatus,
  RESTOCK_OUTCOMES,
  type ReturnDispositionValue,
  type ReturnLineStockDto,
  type ReturnListDto,
} from "./list-dto";

/**
 * Wave 3b-1b-3 — what a 2xx of each returns write must say before the web calls it success: it names the submitted
 * return, a status that write can produce (replay-aware) and, for the accept decision, one coherent outcome per
 * submitted line. Anything else is an UNKNOWN result, never success and never a refusal. Client-safe.
 */

export interface StatusAnswer {
  readonly returnId: string;
  readonly status: string;
}

export interface CreateAnswer extends StatusAnswer {
  readonly replay: boolean;
}

export interface VersionedAnswer extends StatusAnswer {
  readonly version: number;
}

export interface MarkReceivedAnswer extends VersionedAnswer {
  readonly duplicate: boolean;
}

export interface InspectionAnswer extends VersionedAnswer {
  readonly changed: boolean;
  readonly completed: boolean;
}

export interface AcceptAnswerLine extends ReturnLineStockDto {
  readonly orderItemRef: string;
  readonly disposition: ReturnDispositionValue;
}

export interface AcceptAnswer extends VersionedAnswer {
  readonly replay: boolean;
  readonly lines: readonly AcceptAnswerLine[];
}

/** One line of the accept intent as submitted, with the returned quantity the guard read for it. */
export interface SubmittedAcceptLine {
  readonly orderItemRef: string;
  readonly disposition: ReturnDispositionValue;
  /** The stock row the staff member chose; `null` = left to the server. */
  readonly itemId: string | null;
  readonly quantity: number;
}

export interface SubmittedCreateLine {
  readonly orderItemRef: string;
  readonly quantity: number;
  readonly reasonCode: string;
  readonly reasonNote?: string;
}

/** The decided refund, sent (again). `unconfirmed` = nobody knows yet whether it was paid: NOT success. */
export type FinishRefundAnswer = { readonly returnId: string } & (
  { readonly state: "completed" } | { readonly state: "unconfirmed"; readonly refundId: string }
);

type Guard<T> = (value: unknown) => value is T;

const AFTER_ACCEPT = [
  "items_accepted",
  "refund_requested",
  "replacement_requested",
  "repair_requested",
  "closed",
];
const AFTER_RECEIPT = [
  "package_received",
  "inspection_completed",
  "items_rejected",
  ...AFTER_ACCEPT,
];
/** The statuses a receipt or an inspection can be CHANGED in. */
const RECEIVING = ["package_received", "inspection_completed"];

function sameRef(a: unknown, b: string): boolean {
  return typeof a === "string" && canonicalRef(a) === canonicalRef(b);
}

function names(value: unknown, returnId: string): value is Record<string, unknown> {
  return isRecord(value) && sameRef(value["returnId"], returnId);
}

function statusIn(value: Record<string, unknown>, allowed: readonly string[]): boolean {
  return typeof value["status"] === "string" && allowed.includes(value["status"]);
}

/** Create names no return yet: a real id and a replay flag; fresh = `requested`, a replay = any lifecycle status. */
export const createAnswer: Guard<CreateAnswer> = (value): value is CreateAnswer =>
  isRecord(value) &&
  uuid(value["returnId"]) &&
  flag(value["replay"]) &&
  (value["replay"] === true ? isReturnStatus(value["status"]) : value["status"] === "requested");

/**
 * A created (or replayed) id counts only when the refreshed plural read shows that return on THIS order with exactly
 * the submitted lines: ref, quantity, reason and note, in any order.
 */
export function createdReturnMatches(
  list: ReturnListDto,
  orderId: string,
  returnId: string,
  lines: readonly SubmittedCreateLine[],
): boolean {
  const own = selectOwnReturn(list, orderId, returnId);
  if (own.status !== "found" || own.returnRequest.items.length !== lines.length) return false;
  const found = own.returnRequest;
  const key = (ref: string, quantity: number, code: string, note: string | null) =>
    JSON.stringify([canonicalRef(ref), quantity, code, note]);
  const stored = found.items
    .map((l) => key(l.orderItemRef, l.quantity, l.reasonCode, l.reasonNote))
    .sort();
  const wanted = lines
    .map((l) => key(l.orderItemRef, l.quantity, l.reasonCode, l.reasonNote ?? null))
    .sort();
  return stored.every((line, index) => line === wanted[index]);
}

export function statusAnswer(returnId: string, status: string): Guard<StatusAnswer> {
  return (value): value is StatusAnswer => names(value, returnId) && value["status"] === status;
}

export function finishRefundAnswer(returnId: string): Guard<FinishRefundAnswer> {
  return (value): value is FinishRefundAnswer =>
    names(value, returnId) &&
    (value["state"] === "completed" ||
      (value["state"] === "unconfirmed" && filled(value["refundId"])));
}

export function markReceivedAnswer(returnId: string): Guard<MarkReceivedAnswer> {
  return (value): value is MarkReceivedAnswer =>
    names(value, returnId) &&
    flag(value["duplicate"]) &&
    count(value["version"]) &&
    statusIn(value, value["duplicate"] === true ? AFTER_RECEIPT : RECEIVING);
}

export function inspectionAnswer(returnId: string): Guard<InspectionAnswer> {
  return (value): value is InspectionAnswer => {
    if (!names(value, returnId) || !count(value["version"])) return false;
    const { changed, completed } = value;
    if (!flag(changed) || !flag(completed)) return false;
    if (completed === true) return changed === true && value["status"] === "inspection_completed";
    return statusIn(value, changed === true ? RECEIVING : AFTER_RECEIPT);
  };
}

/** `closed` is the replay of a rejection that was closed since. */
export function rejectAnswer(returnId: string): Guard<VersionedAnswer> {
  return (value): value is VersionedAnswer =>
    names(value, returnId) &&
    count(value["version"]) &&
    statusIn(value, ["items_rejected", "closed"]);
}

/** The server's own rules for a possible stock outcome (`stock-outcome-validation.ts`), against what was submitted. */
function coherentLine(line: Record<string, unknown>, wanted: SubmittedAcceptLine): boolean {
  const { disposition, requestedQuantity, appliedQuantity, shortfall, outcome } = line;
  const { itemId, warehouseId } = line;
  if (disposition !== wanted.disposition || requestedQuantity !== wanted.quantity) return false;
  if (!count(appliedQuantity)) return false;
  const applied = appliedQuantity as number;
  if (applied > wanted.quantity) return false;
  if (typeof outcome !== "string" || !(RESTOCK_OUTCOMES as readonly string[]).includes(outcome))
    return false;
  const noRow = itemId === null && warehouseId === null;
  if (!noRow && !(uuid(itemId) && uuid(warehouseId))) return false;
  if (disposition !== "restock") {
    return outcome === "no_stock_effect" && applied === 0 && shortfall === 0 && noRow;
  }
  if (shortfall !== wanted.quantity - applied) return false;
  if (wanted.itemId !== null && !sameRef(itemId, wanted.itemId)) return false;
  if (applied > 0 && noRow) return false;
  switch (outcome) {
    case "restocked":
      return applied === wanted.quantity;
    case "capped":
      return applied < wanted.quantity;
    case "no_recorded_deduction":
      return applied === 0 && noRow;
    default:
      return false; // a restock line never answers `no_stock_effect`
  }
}

export function acceptAnswer(
  returnId: string,
  submitted: readonly SubmittedAcceptLine[],
): Guard<AcceptAnswer> {
  return (value): value is AcceptAnswer => {
    if (!names(value, returnId) || !flag(value["replay"]) || !count(value["version"])) return false;
    if (!statusIn(value, value["replay"] === true ? AFTER_ACCEPT : ["items_accepted"]))
      return false;
    const lines = value["lines"];
    if (!Array.isArray(lines) || lines.length !== submitted.length) return false;
    const seen = new Set<string>();
    const warehouseOf = new Map<string, string>();
    for (const line of lines as unknown[]) {
      if (!isRecord(line) || typeof line["orderItemRef"] !== "string") return false;
      const ref = canonicalRef(line["orderItemRef"]);
      const wanted = submitted.find((l) => canonicalRef(l.orderItemRef) === ref);
      if (wanted === undefined || seen.has(ref) || !coherentLine(line, wanted)) return false;
      seen.add(ref);
      const { itemId, warehouseId } = line;
      if (typeof itemId === "string" && typeof warehouseId === "string") {
        // one stock row lives in one warehouse
        const item = canonicalRef(itemId);
        const warehouse = canonicalRef(warehouseId);
        if ((warehouseOf.get(item) ?? warehouse) !== warehouse) return false;
        warehouseOf.set(item, warehouse);
      }
    }
    return true;
  };
}
