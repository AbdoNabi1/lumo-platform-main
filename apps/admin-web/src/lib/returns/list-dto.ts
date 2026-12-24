import { RETURN_LIFECYCLE_TRANSITIONS } from "@/lib/return-lifecycle";
import {
  canonicalRef,
  count,
  filled,
  finite,
  flag,
  isRecord,
  listOf,
  nullable,
  oneOf,
  optional,
  positive,
  shape,
  text,
  type Check,
  uuid,
} from "./check";
import { RETURNS_UI_VERSION } from "./ui-version";

/**
 * Wave 3b-1b-3 — `GET /orders/:orderId/returns` as `apps/admin/src/http/returns-routes.ts` answers it, and the strict
 * validator for it: a body this file does not fully recognise is an ERROR, never an empty list. Client-safe.
 */

export const RETURN_DISPOSITIONS = ["restock", "discard", "refurbish", "return_to_vendor"] as const;
export type ReturnDispositionValue = (typeof RETURN_DISPOSITIONS)[number];

export const RESTOCK_OUTCOMES = [
  "restocked",
  "capped",
  "no_recorded_deduction",
  "no_stock_effect",
] as const;
export type RestockOutcomeKind = (typeof RESTOCK_OUTCOMES)[number];

export const RESOLUTION_OUTCOMES = ["refund", "replacement", "repair"] as const;
export type ResolutionOutcomeValue = (typeof RESOLUTION_OUTCOMES)[number];

export const REFUND_SETTLEMENTS = ["completed", "unconfirmed", "refused", "not_started"] as const;
export type RefundSettlementValue = (typeof REFUND_SETTLEMENTS)[number];

export interface ReturnInspectionDto {
  readonly state: "full" | "legacy" | "review";
  readonly passed: boolean | null;
  readonly note: string | null;
  readonly confirmedQuantity: number | null;
  readonly actorId: string | null;
  readonly actorLabel?: string;
  readonly at: string | null;
}

export interface ReturnLineStockDto {
  readonly requestedQuantity: number;
  readonly appliedQuantity: number;
  readonly shortfall: number;
  readonly outcome: RestockOutcomeKind;
  readonly itemId: string | null;
  readonly warehouseId: string | null;
}

export interface ReturnLineDto {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly quantity: number;
  readonly reasonCode: string;
  readonly reasonNote: string | null;
  readonly disposition: ReturnDispositionValue | null;
  readonly inspection: ReturnInspectionDto | null;
  readonly outcome: ReturnLineStockDto | null;
}

export interface RestockCandidateDto {
  readonly itemId: string;
  readonly warehouseId: string;
  readonly warehouseName: string | null;
  readonly remaining: number;
}

export type PoolState = "eligible" | "exhausted" | "absent" | "review" | "pending";

export interface AcceptPreviewLineDto {
  readonly orderItemRef: string;
  readonly requestedQuantity: number;
  readonly candidates: readonly RestockCandidateDto[];
  readonly poolState: PoolState;
  readonly shipmentPending: boolean;
  readonly manualReturnRestock:
    | { readonly state: "known"; readonly quantity: number; readonly scope: string }
    | { readonly state: "unavailable" };
}

export type AcceptPreviewDto =
  { readonly lines: readonly AcceptPreviewLineDto[] } | { readonly unavailable: true };

export interface ReturnV2Dto {
  readonly id: string;
  readonly orderRef: string;
  readonly status: string;
  readonly version: number;
  readonly createdAt: string | null;
  readonly items: readonly ReturnLineDto[];
  readonly inspectionReview: boolean;
  readonly receipt: {
    readonly kind: "manual" | "legacy_staff_receipt";
    readonly actorId: string;
    /** Additive: the name to show for the id, on a newer server. */
    readonly actorLabel?: string;
    readonly receivedAt: string;
    readonly note: string | null;
  } | null;
  readonly receiptEvidence: "recorded" | "missing" | "not_applicable";
  readonly rejection: {
    readonly actorId: string;
    readonly actorLabel?: string;
    readonly decidedAt: string;
    readonly note: string | null;
  } | null;
  readonly rmaNumber: string | null;
  readonly approved: boolean | null;
  readonly approvalNote: string | null;
  readonly refundOutcome: ResolutionOutcomeValue | null;
  readonly refundAmountMinor: number | null;
  readonly refundCurrency: string | null;
  /**
   * Wave 3b-2a: what became of the decided refund, and the payment that holds it. Absent = none was decided, Payments
   * could not be read, or an older API; it never means "not started".
   */
  readonly refundSettlement?: RefundSettlementValue;
  readonly refundPaymentIntentId?: string | null;
  /** Present while the return is `inspection_completed`. */
  readonly acceptPreview?: AcceptPreviewDto;
  readonly acceptDecision: {
    readonly actorId: string;
    readonly actorLabel?: string;
    readonly decidedAt: string;
  } | null;
}

export interface ReturnableLineDto {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly ordered: number;
  readonly committed: number;
  readonly available: number;
  readonly blocked: boolean;
}

export interface ReturnListDto {
  readonly returnsUiVersion: typeof RETURNS_UI_VERSION;
  readonly orderRef: string;
  /** Every readable return of the order, oldest first. */
  readonly items: readonly ReturnV2Dto[];
  readonly returnable: readonly ReturnableLineDto[];
  readonly blocked: {
    readonly code: "RETURN_REVIEW_REQUIRED";
    readonly reasons: readonly {
      readonly code: string;
      readonly returnId: string;
      readonly orderItemRef?: string;
    }[];
  } | null;
  readonly unreadable: readonly { readonly returnId: string; readonly orderRef: string }[];
  readonly createRefusal: "RETURN_ORDER_NOT_SHIPPED" | null;
}

export function isReturnStatus(value: unknown): value is string {
  return typeof value === "string" && Object.hasOwn(RETURN_LIFECYCLE_TRANSITIONS, value);
}

const inspection = shape({
  state: oneOf("full", "legacy", "review"),
  passed: nullable(flag),
  note: nullable(text),
  confirmedQuantity: nullable(finite),
  actorId: nullable(text),
  actorLabel: optional(text),
  at: nullable(text),
});

const stockOutcome = shape({
  requestedQuantity: finite,
  appliedQuantity: count,
  shortfall: count,
  outcome: oneOf(...RESTOCK_OUTCOMES),
  itemId: nullable(filled),
  warehouseId: nullable(filled),
});

// `quantity` is any finite number on purpose: a corrupt stored 0 or 1.5 is a BLOCKED line to show, not a failed read.
const line = shape({
  orderItemRef: filled,
  productRef: text,
  variantRef: nullable(text),
  quantity: finite,
  reasonCode: text,
  reasonNote: nullable(text),
  disposition: nullable(oneOf(...RETURN_DISPOSITIONS)),
  inspection: nullable(inspection),
  outcome: nullable(stockOutcome),
});

const candidate = shape({
  itemId: uuid,
  warehouseId: uuid,
  warehouseName: nullable(text),
  remaining: positive,
});

const previewLine = shape({
  orderItemRef: filled,
  requestedQuantity: finite,
  candidates: listOf(candidate),
  poolState: oneOf("eligible", "exhausted", "absent", "review", "pending"),
  shipmentPending: flag,
  manualReturnRestock: (value) =>
    isRecord(value) &&
    (value["state"] === "unavailable" ||
      (value["state"] === "known" &&
        count(value["quantity"]) &&
        value["scope"] === "variant_since_first_shipment")),
});

/**
 * The server's own publishing rules (`services/returns` `accept-preview-validation.ts`) against the return's lines in
 * persisted order: one entry per line, the same ref and quantity, distinct rows, an `eligible` pool with at least one,
 * and `pending` agreeing with its flag.
 */
export function isPreviewOf(
  value: unknown,
  lines: readonly { readonly orderItemRef: string; readonly quantity: number }[],
): value is readonly AcceptPreviewLineDto[] {
  if (!Array.isArray(value) || value.length !== lines.length) return false;
  return lines.every((line, index) => {
    const stated: unknown = value[index];
    if (!previewLine(stated)) return false;
    const entry = stated as AcceptPreviewLineDto;
    const rows = new Set(entry.candidates.map((row) => canonicalRef(row.itemId)));
    return (
      canonicalRef(entry.orderItemRef) === canonicalRef(line.orderItemRef) &&
      entry.requestedQuantity === line.quantity &&
      rows.size === entry.candidates.length &&
      (entry.poolState !== "eligible" || rows.size > 0) &&
      entry.shipmentPending === (entry.poolState === "pending")
    );
  });
}

/** `{ unavailable: true }` or `{ lines }`, never a mixture of the two. */
function isPreviewAnswer(value: unknown, lines: ReturnV2Dto["items"]): boolean {
  if (!isRecord(value)) return false;
  if ("unavailable" in value) return value["unavailable"] === true && !("lines" in value);
  return isPreviewOf(value["lines"], lines);
}

const returnFields = shape({
  id: filled,
  orderRef: text,
  status: isReturnStatus,
  version: count,
  createdAt: nullable(text),
  items: listOf(line),
  inspectionReview: flag,
  receipt: nullable(
    shape({
      kind: oneOf("manual", "legacy_staff_receipt"),
      actorId: text,
      actorLabel: optional(text),
      receivedAt: text,
      note: nullable(text),
    }),
  ),
  receiptEvidence: oneOf("recorded", "missing", "not_applicable"),
  rejection: nullable(
    shape({ actorId: text, actorLabel: optional(text), decidedAt: text, note: nullable(text) }),
  ),
  rmaNumber: nullable(text),
  approved: nullable(flag),
  approvalNote: nullable(text),
  refundOutcome: nullable(oneOf(...RESOLUTION_OUTCOMES)),
  refundAmountMinor: nullable(finite),
  refundCurrency: nullable(text),
  refundSettlement: optional(oneOf(...REFUND_SETTLEMENTS)),
  refundPaymentIntentId: optional(nullable(filled)),
  acceptDecision: nullable(shape({ actorId: text, actorLabel: optional(text), decidedAt: text })),
});

const returnRequest: Check = (value) => {
  if (!isRecord(value) || !returnFields(value)) return false;
  const stated = value["acceptPreview"];
  // The route always states a preview (or `unavailable`) for an inspected return.
  if (stated === undefined) return value["status"] !== "inspection_completed";
  return isPreviewAnswer(stated, value["items"] as ReturnV2Dto["items"]);
};

const returnList = shape({
  returnsUiVersion: oneOf(RETURNS_UI_VERSION),
  orderRef: filled,
  items: listOf(returnRequest),
  returnable: listOf(
    shape({
      orderItemRef: filled,
      productRef: text,
      variantRef: nullable(text),
      ordered: finite,
      committed: finite,
      available: finite,
      blocked: flag,
    }),
  ),
  blocked: nullable(
    shape({
      code: oneOf("RETURN_REVIEW_REQUIRED"),
      reasons: listOf(
        shape({
          code: text,
          returnId: text,
          orderItemRef: (value) => value === undefined || text(value),
        }),
      ),
    }),
  ),
  unreadable: listOf(shape({ returnId: text, orderRef: text })),
  createRefusal: nullable(oneOf("RETURN_ORDER_NOT_SHIPPED")),
});

/** An order ref as the returns repository matches it: outer spaces and a UUID's letter case do not count. */
export function sameOrderRef(a: string, b: string): boolean {
  return canonicalRef(a.trim()) === canonicalRef(b.trim());
}

/**
 * A list that says one thing about which return is whose: every readable return names the list's own order, and no id
 * appears twice, readable or not. The order text of an unreadable row is whatever was stored and is not judged.
 */
function isUnambiguous(list: ReturnListDto): boolean {
  const ids = [
    ...list.items.map((item) => item.id),
    ...list.unreadable.map((row) => row.returnId),
  ].map(canonicalRef);
  return (
    new Set(ids).size === ids.length &&
    list.items.every((item) => sameOrderRef(item.orderRef, list.orderRef))
  );
}

export type OwnReturn =
  | { readonly status: "found"; readonly returnRequest: ReturnV2Dto }
  | { readonly status: "absent" | "unreadable" | "ambiguous" };

/** The one way to pick a return of an order out of a list: nothing is picked from an ambiguous or foreign one. */
export function selectOwnReturn(list: ReturnListDto, orderId: string, returnId: string): OwnReturn {
  if (!sameOrderRef(list.orderRef, orderId) || !isUnambiguous(list)) return { status: "ambiguous" };
  const wanted = canonicalRef(returnId);
  const returnRequest = list.items.find((item) => canonicalRef(item.id) === wanted);
  if (returnRequest !== undefined) return { status: "found", returnRequest };
  const unreadable = list.unreadable.some((row) => canonicalRef(row.returnId) === wanted);
  return { status: unreadable ? "unreadable" : "absent" };
}

export function isReturnListDto(value: unknown): value is ReturnListDto {
  return returnList(value) && isUnambiguous(value as ReturnListDto);
}
