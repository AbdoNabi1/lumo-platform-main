import { ProductRef, UniqueEntityId } from "@platform/domain";
import type { Result } from "@platform/types";
import { UnexpectedError } from "@platform/utils";
import {
  ReturnAttempt,
  type ReturnAttemptKind,
  type ReturnAttemptOutcome,
} from "../domain/return-attempt";
import { hasAcceptConflict } from "../domain/accept-conflict";
import { canonicalRef } from "../domain/return-capacity";
import { ReturnInspection } from "../domain/return-inspection";
import { isCoherentStockOutcomes, type StockOutcomeLine } from "../domain/stock-outcome-validation";
import {
  AcceptDecision,
  type AcceptIntentLine,
  type ReturnLineOutcome,
} from "../domain/value-objects/accept-decision";
import { ReturnItem } from "../domain/value-objects/return-item";
import { ReturnRequest, type StoredJsonObject } from "../domain/return-request";
import { RefundDecision, type ResolutionOutcome } from "../domain/value-objects/refund-decision";
import { ReturnApproval } from "../domain/value-objects/return-approval";
import { ReturnDisposition } from "../domain/value-objects/return-disposition";
import { ReturnReceipt } from "../domain/value-objects/return-receipt";
import { ReturnReason } from "../domain/value-objects/return-reason";
import { ReturnStatus, type ReturnStatusValue } from "../domain/value-objects/return-status";
import { ReturnSubmission } from "../domain/value-objects/return-submission";

export interface ReturnItemJson {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly quantity: number;
  readonly reason: { readonly code: string; readonly note?: string };
  readonly disposition?: string;
  /** Legacy rows have none; written as `null` for a variant-less line. */
  readonly variantRef?: string | null;
}
export interface ReturnApprovalJson {
  readonly approved: boolean;
  readonly note?: string;
  readonly decidedAt: string;
}
export interface ReturnInspectionJson {
  readonly id: string;
  readonly itemRef: string;
  readonly passed: boolean;
  readonly note?: string;
  readonly occurredAt: string;
  /** Absent on an entry written before wave 3b-1b-3 (it proves nothing about who inspected how much). */
  readonly actorId?: string;
  readonly confirmedQuantity?: number;
}
export interface RefundDecisionJson {
  readonly outcome: ResolutionOutcome;
  readonly amountMinor?: number;
  readonly currency?: string;
}

export interface ReturnRequestRow {
  readonly id: string;
  readonly orderRef: string;
  readonly items: readonly ReturnItemJson[];
  readonly status: string;
  readonly approval: ReturnApprovalJson | Record<string, never>;
  readonly rmaNumber: string | null;
  readonly inspections: readonly ReturnInspectionJson[];
  readonly refundDecision: RefundDecisionJson | Record<string, never>;
  readonly version: number;
  readonly createdAt: Date;
  /** Both null for an unkeyed legacy create (a CHECK keeps the pair together). */
  readonly submissionKey: string | null;
  readonly submissionDigest: string | null;
  /** The `decision` JSONB column, stored verbatim (`{}` = unset). */
  readonly decision: StoredJsonObject;
  /** The `receipt_evidence` JSONB column, stored verbatim (`{}` = none). */
  readonly receiptEvidence: StoredJsonObject;
}
export interface AttemptRow {
  readonly id: string;
  readonly kind: string;
  readonly outcome: string;
  readonly reference: string | null;
  readonly occurredAt: Date;
}

function must<T>(result: Result<T, { message: string }>, what: string): T {
  if (!result.ok) {
    throw new UnexpectedError(`Corrupt return row: invalid ${what} (${result.error.message})`);
  }
  return result.value;
}

function isSet<T extends object>(value: T | Record<string, never>): value is T {
  return Object.keys(value).length > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The stored items must be a NON-EMPTY array of objects shaped like {@link ReturnItemJson} (text ref/product, numeric
 * quantity, reason object with a text code). A numeric quantity that is wrong (0, 1.5…) still hydrates: the capacity
 * rule blocks that line. Anything else is corrupt and goes to the unreadable/review path, never to a guessed value.
 */
function storedItems(value: unknown): readonly ReturnItemJson[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new UnexpectedError("Corrupt return row: items must be a non-empty array");
  }
  for (const item of value as unknown[]) {
    const valid =
      isPlainObject(item) &&
      typeof item["orderItemRef"] === "string" &&
      typeof item["productRef"] === "string" &&
      typeof item["quantity"] === "number" &&
      isPlainObject(item["reason"]) &&
      typeof item["reason"]["code"] === "string" &&
      (item["reason"]["note"] === undefined ||
        item["reason"]["note"] === null ||
        typeof item["reason"]["note"] === "string");
    if (!valid) throw new UnexpectedError("Corrupt return row: an item has an invalid shape");
  }
  return value as readonly ReturnItemJson[];
}

/**
 * A stored approval is either `{}` (no decision yet) or a REAL approval: boolean `approved` and a valid decision time.
 * A half-filled object is never completed into a decision (it would manufacture a rejection or an approval).
 */
function storedApproval(value: unknown): ReturnApproval | undefined {
  if (!isPlainObject(value))
    throw new UnexpectedError("Corrupt return row: approval is not an object");
  if (Object.keys(value).length === 0) return undefined;
  const { approved, decidedAt, note } = value;
  // The only writer is `toRow` (`Date#toISOString`), so a stored time must be exactly what that writes: a finite parse
  // that round-trips unchanged. JS silently shifts impossible dates (2026-02-31 becomes March 3), which would fabricate
  // a decision time for a row that never had one.
  const at = typeof decidedAt === "string" ? new Date(decidedAt) : undefined;
  if (
    typeof approved !== "boolean" ||
    typeof decidedAt !== "string" ||
    at === undefined ||
    Number.isNaN(at.getTime()) ||
    at.toISOString() !== decidedAt ||
    (note !== undefined && note !== null && typeof note !== "string")
  ) {
    throw new UnexpectedError("Corrupt return row: approval is not a valid decision");
  }
  const text = typeof note === "string" ? note : undefined;
  return approved ? ReturnApproval.approve(at, text) : ReturnApproval.reject(at, text);
}

/**
 * A stored instant must be exactly what `Date#toISOString` (its only writer) produces: a finite parse that round-trips
 * unchanged. Parseability alone accepts `2026-02-31T00:00:00.000Z` (JS shifts it to March 3), which would invent a time
 * and rewrite the prior fact on the next save; `"0"` and other lenient spellings parse too.
 */
function isExactIsoInstant(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const at = new Date(value);
  return !Number.isNaN(at.getTime()) && at.toISOString() === value;
}

/**
 * The stored inspections must be an array of well-formed entries: text id and item reference, boolean result, a valid
 * time, optional text note, and — only when present — a non-blank text `actorId` and a positive safe-integer
 * `confirmedQuantity`. A wrongly TYPED evidence field is corrupt (never read as "no evidence" and never completed).
 */
function storedInspections(value: unknown): readonly ReturnInspectionJson[] {
  if (!Array.isArray(value)) {
    throw new UnexpectedError("Corrupt return row: inspections is not an array");
  }
  for (const entry of value as unknown[]) {
    const valid =
      isPlainObject(entry) &&
      typeof entry["id"] === "string" &&
      typeof entry["itemRef"] === "string" &&
      typeof entry["passed"] === "boolean" &&
      isExactIsoInstant(entry["occurredAt"]) &&
      (entry["note"] === undefined ||
        entry["note"] === null ||
        typeof entry["note"] === "string") &&
      (entry["actorId"] === undefined ||
        (typeof entry["actorId"] === "string" && /\S/.test(entry["actorId"]))) &&
      (entry["confirmedQuantity"] === undefined ||
        (typeof entry["confirmedQuantity"] === "number" &&
          Number.isSafeInteger(entry["confirmedQuantity"]) &&
          entry["confirmedQuantity"] > 0));
    if (!valid) throw new UnexpectedError("Corrupt return row: an inspection has an invalid shape");
  }
  return value as readonly ReturnInspectionJson[];
}

/** The receipt column: `{}` = none; otherwise exactly a manual or legacy staff receipt (see {@link ReturnReceipt.fromStored}). */
function storedReceipt(value: unknown): ReturnReceipt | undefined {
  const read = ReturnReceipt.fromStored(value);
  if (!read.ok) {
    throw new UnexpectedError(
      `Corrupt return row: invalid receipt evidence (${read.error.message})`,
    );
  }
  return read.value;
}

/** A stored JSON object column must be a plain object; anything else is a corrupt row (fail closed, never guess). */
function storedObject(value: unknown, what: string): StoredJsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new UnexpectedError(`Corrupt return row: ${what} is not a JSON object`);
  }
  return value as StoredJsonObject;
}

const ACCEPTED_STATUSES = [
  "items_accepted",
  "refund_requested",
  "replacement_requested",
  "repair_requested",
  "closed",
];

function storedAccept(
  value: StoredJsonObject,
  context: {
    readonly status: string;
    readonly items: readonly ReturnItemJson[];
    /** The row's ACTUAL approval and its tenant-scoped attempt log (the repository reads them tenant-predicated). */
    readonly approval: ReturnApproval | undefined;
    readonly attempts: readonly ReturnAttempt[];
  },
): AcceptDecision | undefined {
  if (value["v"] !== undefined && value["v"] !== 1)
    throw new UnexpectedError("Corrupt return row: unsupported decision version");
  const raw = value["accept"];
  if (raw === undefined) return undefined;
  const invalid = (): never => {
    throw new UnexpectedError("Corrupt return row: invalid accept decision");
  };
  if (
    !isPlainObject(raw) ||
    typeof raw["actorId"] !== "string" ||
    !/\S/.test(raw["actorId"]) ||
    !isExactIsoInstant(raw["decidedAt"]) ||
    !Array.isArray(raw["intent"]) ||
    !Array.isArray(raw["outcomes"]) ||
    typeof raw["intentDigest"] !== "string"
  )
    return invalid();
  const validRef = (ref: unknown): ref is string =>
    typeof ref === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(ref);
  const validNullableRef = (ref: unknown): boolean => ref === null || validRef(ref);
  const validDisposition = (v: unknown): boolean =>
    typeof v === "string" && ReturnDisposition.create(v).ok;
  for (const line of raw["intent"] as unknown[]) {
    if (
      !isPlainObject(line) ||
      !validRef(line["orderItemRef"]) ||
      !validDisposition(line["disposition"]) ||
      !validNullableRef(line["itemId"])
    )
      return invalid();
  }
  for (const line of raw["outcomes"] as unknown[]) {
    if (
      !isPlainObject(line) ||
      !validRef(line["orderItemRef"]) ||
      !validDisposition(line["disposition"]) ||
      !Number.isSafeInteger(line["requestedQuantity"]) ||
      !Number.isSafeInteger(line["appliedQuantity"]) ||
      (line["requestedQuantity"] as number) <= 0 ||
      (line["appliedQuantity"] as number) < 0 ||
      (line["appliedQuantity"] as number) > (line["requestedQuantity"] as number) ||
      !["restocked", "capped", "no_recorded_deduction", "no_stock_effect"].includes(
        line["outcome"] as string,
      ) ||
      !validNullableRef(line["itemId"]) ||
      !validNullableRef(line["warehouseId"])
    )
      return invalid();
  }
  const intent = raw["intent"] as AcceptIntentLine[];
  const outcomes = raw["outcomes"] as ReturnLineOutcome[];
  const decision = AcceptDecision.create(
    raw["actorId"],
    new Date(raw["decidedAt"]),
    intent,
    outcomes,
  );
  if (
    decision.intentDigest !== raw["intentDigest"] ||
    decision.intent.some(
      (line, i) =>
        line.orderItemRef !== intent[i]?.orderItemRef ||
        line.disposition !== intent[i]?.disposition ||
        line.itemId !== intent[i]?.itemId,
    ) ||
    new Set(intent.map((l) => l.orderItemRef)).size !== intent.length ||
    new Set(outcomes.map((l) => l.orderItemRef)).size !== outcomes.length ||
    intent.length !== outcomes.length
  )
    return invalid();
  // The digest only authenticates the intent. The evidence must also be exactly what the return itself says: an
  // accept-compatible status with no rejection beside it (a stored reject key, a rejected approval or any failed accept
  // attempt: the same predicate that refuses a fresh decision on such a return), one stored line per intent line with the
  // same disposition, and outcomes that are semantically possible for those lines (the validator that guards the live
  // port answer). A row with no accept proof never reaches this point, so legacy rows are not judged by it.
  if (
    !ACCEPTED_STATUSES.includes(context.status) ||
    hasAcceptConflict({
      storedDecision: value,
      approval: context.approval,
      attempts: context.attempts,
    })
  )
    return invalid();
  if (context.items.length === 0 || context.items.length !== decision.intent.length)
    return invalid();
  const lines: StockOutcomeLine[] = [];
  for (const item of context.items) {
    const ref = canonicalRef(item.orderItemRef);
    const chosen = decision.intent.find((line) => line.orderItemRef === ref);
    if (
      !chosen ||
      item.disposition === undefined ||
      item.disposition !== chosen.disposition ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity <= 0
    )
      return invalid();
    lines.push({
      orderItemRef: ref,
      quantity: item.quantity,
      disposition: chosen.disposition,
      itemId: chosen.itemId,
    });
  }
  if (!isCoherentStockOutcomes(lines, decision.outcomes)) return invalid();
  return decision;
}

/** Persistence ↔ aggregate mapping for {@link ReturnRequest}. Mapping only — no I/O. */
export class ReturnRequestMapper {
  static toDomain(row: ReturnRequestRow, attempts: readonly AttemptRow[] = []): ReturnRequest {
    // The pair is CHECK-constrained together; a half-set pair can only be a corrupt row.
    if ((row.submissionKey === null) !== (row.submissionDigest === null)) {
      throw new UnexpectedError(
        "Corrupt return row: submission key and digest must be set together",
      );
    }
    const submission =
      row.submissionKey !== null && row.submissionDigest !== null
        ? must(ReturnSubmission.create(row.submissionKey, row.submissionDigest), "submission")
        : undefined;

    const attemptLog = attempts.map((a) =>
      ReturnAttempt.create(
        UniqueEntityId.from(a.id),
        a.kind as ReturnAttemptKind,
        a.outcome as ReturnAttemptOutcome,
        a.occurredAt,
        a.reference ?? undefined,
      ),
    );
    const approval = storedApproval(row.approval);

    return ReturnRequest.reconstitute(
      UniqueEntityId.from(row.id),
      row.orderRef,
      storedItems(row.items).map((itemJson) =>
        ReturnItem.create(
          UniqueEntityId.from(itemJson.orderItemRef),
          itemJson.orderItemRef,
          must(ProductRef.create(itemJson.productRef), "item productRef"),
          itemJson.quantity,
          must(ReturnReason.create(itemJson.reason.code, itemJson.reason.note), "return reason"),
          itemJson.disposition === undefined
            ? undefined
            : must(ReturnDisposition.create(itemJson.disposition), "return disposition"),
          itemJson.variantRef ?? null,
        ),
      ),
      ReturnStatus.from(row.status as ReturnStatusValue),
      row.version,
      {
        attempts: attemptLog,
        inspections: storedInspections(row.inspections).map((i) =>
          ReturnInspection.create(
            UniqueEntityId.from(i.id),
            i.itemRef,
            i.passed,
            new Date(i.occurredAt),
            i.note ?? undefined,
            { actorId: i.actorId, confirmedQuantity: i.confirmedQuantity },
          ),
        ),
        approval,
        rmaNumber: row.rmaNumber ?? undefined,
        refundDecision: isSet(row.refundDecision)
          ? must(
              RefundDecision.create(
                row.refundDecision.outcome,
                row.refundDecision.amountMinor,
                row.refundDecision.currency,
              ),
              "refund decision",
            )
          : undefined,
        createdAt: row.createdAt,
        submission,
        decision: storedObject(row.decision, "decision"),
        acceptDecision: storedAccept(storedObject(row.decision, "decision"), {
          status: row.status,
          items: storedItems(row.items),
          approval,
          attempts: attemptLog,
        }),
        receipt: storedReceipt(row.receiptEvidence),
      },
    );
  }

  static toRow(returnRequest: ReturnRequest, tenantId: string) {
    return {
      id: returnRequest.id.toString(),
      tenantId,
      orderRef: returnRequest.orderRef,
      items: returnRequest.items.map((item) => ({
        orderItemRef: item.orderItemRef,
        productRef: item.productRef.value,
        quantity: item.quantity,
        reason: { code: item.reason.code, note: item.reason.note },
        disposition: item.disposition?.value,
        variantRef: item.variantRef,
      })),
      status: returnRequest.status.value,
      approval:
        returnRequest.approval === undefined
          ? {}
          : {
              approved: returnRequest.approval.approved,
              note: returnRequest.approval.note,
              decidedAt: returnRequest.approval.decidedAt.toISOString(),
            },
      rmaNumber: returnRequest.rmaNumber ?? null,
      inspections: returnRequest.inspections.map((i) => ({
        id: i.id.toString(),
        itemRef: i.itemRef,
        passed: i.passed,
        note: i.note,
        occurredAt: i.occurredAt.toISOString(),
        ...(i.actorId === undefined ? {} : { actorId: i.actorId }),
        ...(i.confirmedQuantity === undefined ? {} : { confirmedQuantity: i.confirmedQuantity }),
      })),
      refundDecision:
        returnRequest.refundDecision === undefined
          ? {}
          : {
              outcome: returnRequest.refundDecision.outcome,
              amountMinor: returnRequest.refundDecision.amountMinor,
              currency: returnRequest.refundDecision.currency,
            },
      submissionKey: returnRequest.submission?.key ?? null,
      submissionDigest: returnRequest.submission?.digest ?? null,
      decision: returnRequest.storedDecision,
      receiptEvidence: returnRequest.storedReceiptEvidence,
      // `undefined` lets the column default (`now()`) apply to an aggregate built without a clock.
      createdAt: returnRequest.createdAt,
      version: 1,
    };
  }

  /** Full append-only attempt log; insertion uses `skipDuplicates` (PK = entity id). */
  static toAttemptRows(returnRequest: ReturnRequest, tenantId: string) {
    return returnRequest.attempts.map((a) => ({
      id: a.id.toString(),
      tenantId,
      returnId: returnRequest.id.toString(),
      kind: a.kind,
      outcome: a.outcome,
      reference: a.reference ?? null,
      occurredAt: a.occurredAt,
    }));
  }
}
