import { createHash } from "node:crypto";
import { AggregateRoot, BusinessRuleError, UniqueEntityId } from "@platform/domain";
import { ValidationError, type FieldIssue } from "@platform/utils";
import { ReturnRefusalError } from "./errors";
import { ReturnTransitioned } from "./events/return-transitioned.event";
import { canonicalRef } from "./return-capacity";
import { ReturnAttempt, type ReturnAttemptKind, type ReturnAttemptOutcome } from "./return-attempt";
import { ReturnInspection } from "./return-inspection";
import type { ReturnItem } from "./value-objects/return-item";
import { ReturnApproval } from "./value-objects/return-approval";
import type { AcceptDecision } from "./value-objects/accept-decision";
import type { ReturnDisposition } from "./value-objects/return-disposition";
import { normalizeNote, ReturnReceipt } from "./value-objects/return-receipt";
import { ReturnRejection } from "./value-objects/return-rejection";
import {
  canTransitionReturn,
  ReturnStatus,
  type ReturnStatusValue,
} from "./value-objects/return-status";
import type { RefundDecision, ResolutionOutcome } from "./value-objects/refund-decision";
import type { ReturnSubmission } from "./value-objects/return-submission";

/** The canonical 3-segment integration-event type for each status (Sprint 4.11) — spans `request`/`package`/`inspection`/`items`/`refund`/`replacement`/`repair` prefixes, not one uniform mapping (see `ReturnTransitioned`'s doc comment). */
const EVENT_TYPE_BY_STATUS: Readonly<Record<ReturnStatusValue, string>> = {
  requested: "returns.request.requested",
  approved: "returns.request.approved",
  rejected: "returns.request.rejected",
  rma_generated: "returns.package.rma_generated",
  package_received: "returns.package.received",
  inspection_completed: "returns.inspection.completed",
  items_accepted: "returns.items.accepted",
  items_rejected: "returns.items.rejected",
  refund_requested: "returns.refund.requested",
  replacement_requested: "returns.replacement.requested",
  repair_requested: "returns.repair.requested",
  closed: "returns.request.closed",
};

const RESOLUTION_STATUS_BY_OUTCOME: Readonly<Record<ResolutionOutcome, ReturnStatusValue>> = {
  refund: "refund_requested",
  replacement: "replacement_requested",
  repair: "repair_requested",
};

/**
 * RFC-4122-shaped (version 5, variant 10) UUID deterministically derived from `input`. `attempts`
 * and `inspections` need a stable id derived from this aggregate's id plus a discriminator, but
 * `id_column` is `@db.Uuid` in Postgres (Phase A.25 Task 11: the previous plain string
 * concatenation — `${this.id}${n}` — was never a valid UUID and broke on the first real write;
 * never caught because no prior test exercised this against real Postgres).
 */
function deterministicUuid(input: string): string {
  const hex = createHash("sha1").update(input).digest("hex").slice(0, 32);
  const timeHiAndVersion = `5${hex.slice(13, 16)}`;
  const variantNibble = ((parseInt(hex[16] ?? "0", 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    timeHiAndVersion,
    `${variantNibble}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join("-");
}

/**
 * The id of the attempt at `index` in a return's append-only attempt log. Attempts are never stored with a sequence
 * column: the id IS the sequence (`recordAttempt` derives it from the log length), so a reload can recover the
 * insertion order from the ids alone — see {@link orderAttemptsForReload}.
 */
export function attemptIdFor(returnId: string, index: number): string {
  return deterministicUuid(`${returnId}:attempt:${index}`);
}

/**
 * Restores a loaded attempt log to a deterministic order that never depends on database row order: ascending
 * `occurredAt`, then the recovered sequence (a map of the N expected ids `attemptIdFor(returnId, 0..N-1)` to their
 * index), then the id itself for entries whose id is not derived (legacy ties). Pure; never rewrites an attempt.
 */
export function orderAttemptsForReload(
  returnId: string,
  attempts: readonly ReturnAttempt[],
): ReturnAttempt[] {
  const sequenceById = new Map<string, number>();
  for (let index = 0; index < attempts.length; index += 1) {
    sequenceById.set(attemptIdFor(returnId, index), index);
  }
  const sequenceOf = (attempt: ReturnAttempt): number =>
    sequenceById.get(attempt.id.toString()) ?? Number.MAX_SAFE_INTEGER;
  return [...attempts].sort((a, b) => {
    const byTime = a.occurredAt.getTime() - b.occurredAt.getTime();
    if (byTime !== 0) return byTime;
    const bySequence = sequenceOf(a) - sequenceOf(b);
    if (bySequence !== 0) return bySequence;
    const idA = a.id.toString();
    const idB = b.id.toString();
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });
}

/** A persisted JSON object column that this wave only stores (domain meaning arrives with the owning task). */
export type StoredJsonObject = Readonly<Record<string, unknown>>;

interface ReturnRequestProps {
  readonly orderRef: string;
  readonly items: ReturnItem[];
  status: ReturnStatus;
  readonly attempts: ReturnAttempt[];
  readonly inspections: ReturnInspection[];
  approval?: ReturnApproval;
  rmaNumber?: string;
  refundDecision?: RefundDecision;
  readonly createdAt?: Date;
  readonly submission?: ReturnSubmission;
  /** The raw `decision` column: T2b writes `reject`; the accept decision (`accept`) is T3's. Replaced, never mutated. */
  storedDecision: StoredJsonObject;
  acceptDecision?: AcceptDecision;
  /** The receipt evidence (`receipt_evidence`); `undefined` = none (a legacy / bypassed state). */
  receipt?: ReturnReceipt;
}

/**
 * What the inspection evidence of ONE stored line amounts to (see {@link ReturnRequest.inspectionCoverage}):
 * `full` = unique authenticated full-quantity evidence; `legacy` = exactly one pre-wave entry still needing its
 * attestation; `missing` = nothing recorded; `review` = ambiguous history (duplicates, a siblings disagreement, a
 * recorded quantity that is not the line's, a duplicated stored line) that only a human may resolve.
 */
export type InspectionLineState = "full" | "legacy" | "missing" | "review";

export interface InspectionLineEvidence {
  /** The stored line's own `orderItemRef`. */
  readonly itemRef: string;
  readonly state: InspectionLineState;
  /** The result of the entry that is the line's evidence (`full`/`legacy`); NEVER set for `review` (no clean pass is projected). */
  readonly passed?: boolean;
  readonly note?: string;
  /** Facts of that same entry (`full`: the authenticated one; `legacy`: whatever the pre-wave entry carried). */
  readonly actorId?: string;
  readonly confirmedQuantity?: number;
  readonly at?: Date;
}

export interface InspectionCoverage {
  /** One entry per stored line, in stored order. */
  readonly lines: readonly InspectionLineEvidence[];
  /** Stored entries naming no line of this return: history that is reviewed, never counted as coverage. */
  readonly unknownRefs: readonly string[];
  /** Some line is in `review` or some entry names no line: nothing may complete, accept or enter more history. */
  readonly review: boolean;
  /** Every line carries unique full evidence AND nothing is under review. */
  readonly complete: boolean;
}

export interface RecordInspectionInput {
  readonly itemRef: string;
  readonly passed: boolean;
  readonly confirmedQuantity: number;
  readonly actorId: string;
  readonly note?: string;
}

export type ReceiptOutcome = "recorded" | "replayed" | "reattested";

export type MissingEvidence =
  { readonly kind: "receipt" } | { readonly kind: "inspection"; readonly itemRef: string };

const NON_BLANK = /\S/;

/** How long a started refund may take to show up in Payments (Payments itself refuses to send any later). */
const REFUND_START_HOLD_MS = 60_000;

/** The namespace of every callback attempt written since T2b. Its separator is `|`, never `:`. */
const LEGACY_CALLBACK_PREFIX = "legacy_staff_v2|";

/**
 * `legacy_staff_v2|` + the JSON array `[source, callbackId]` with every colon written as the literal JSON escape `\u003a`.
 * Injective in the pair (a literal backslash in the text is itself escaped by JSON as `\\`, so `\u003a` text and a real
 * colon never alias), and it holds NO raw colon. Every pre-wave key (`${source}:${callbackId}`) holds at least one raw colon,
 * so the new alphabet is disjoint from all old references whatever strings an old request carried.
 */
function legacyCallbackReference(source: string, callbackId: string): string {
  return `${LEGACY_CALLBACK_PREFIX}${JSON.stringify([source, callbackId]).replaceAll(":", "\\u003a")}`;
}

function invalid(field: string, message: string): ValidationError {
  return new ValidationError("Invalid return request", [{ field, message }]);
}

function requireActor(actorId: unknown): string {
  if (typeof actorId !== "string" || !NON_BLANK.test(actorId))
    throw invalid("actorId", "must not be blank");
  return actorId;
}

function requireNote(note: string | undefined): string | undefined {
  const normalized = normalizeNote(note);
  if (!normalized.ok) throw normalized.error;
  return normalized.value;
}

/**
 * The RMA (Return Merchandise Authorization) lifecycle, inspection results, return decisions,
 * reasons, and dispositions (Sprint 4.11). Full lifecycle: `requested` → `approved`/`rejected` →
 * `rma_generated` → `package_received` → `inspection_completed` → `items_accepted`/`items_rejected`
 * → `refund_requested`/`replacement_requested`/`repair_requested` → `closed`. Never captures
 * refunds, moves inventory, modifies orders/shipments/fulfillment, or calculates prices/taxes —
 * refunds go through `PaymentsPort` (amount caller-provided), restocking through `InventoryPort`,
 * shipment verification through `ShippingPort`.
 */
export class ReturnRequest extends AggregateRoot<ReturnRequestProps> {
  static create(
    id: UniqueEntityId,
    orderRef: string,
    items: readonly ReturnItem[],
    extra: { readonly createdAt?: Date; readonly submission?: ReturnSubmission } = {},
  ): ReturnRequest {
    return new ReturnRequest(
      {
        orderRef,
        items: [...items],
        status: ReturnStatus.requested(),
        attempts: [],
        inspections: [],
        createdAt: extra.createdAt,
        submission: extra.submission,
        storedDecision: {},
      },
      id,
    );
  }

  /**
   * Rebuilds a persisted return request exactly as stored - no domain events raised, persisted
   * `version` carried for optimistic locking (ADR-0003, G-12).
   */
  static reconstitute(
    id: UniqueEntityId,
    orderRef: string,
    items: readonly ReturnItem[],
    status: ReturnStatus,
    version: number,
    extra: {
      readonly attempts?: readonly ReturnAttempt[];
      readonly inspections?: readonly ReturnInspection[];
      readonly approval?: ReturnApproval;
      readonly rmaNumber?: string;
      readonly refundDecision?: RefundDecision;
      readonly createdAt?: Date;
      readonly submission?: ReturnSubmission;
      readonly decision?: StoredJsonObject;
      readonly acceptDecision?: AcceptDecision;
      readonly receipt?: ReturnReceipt;
    } = {},
  ): ReturnRequest {
    return new ReturnRequest(
      {
        orderRef,
        items: [...items],
        status,
        attempts:
          extra.attempts === undefined ? [] : orderAttemptsForReload(id.toString(), extra.attempts),
        inspections: extra.inspections === undefined ? [] : [...extra.inspections],
        approval: extra.approval,
        rmaNumber: extra.rmaNumber,
        refundDecision: extra.refundDecision,
        createdAt: extra.createdAt,
        submission: extra.submission,
        storedDecision: extra.decision ?? {},
        acceptDecision: extra.acceptDecision,
        receipt: extra.receipt,
      },
      id,
      version,
    );
  }

  /** The generic, validated transition — every status-changing named method below delegates to this. Computes its own canonical event type per status (`EVENT_TYPE_BY_STATUS`), not a uniform `<status>` string. */
  transition(toStatus: ReturnStatusValue, eventId: string, occurredAt: Date): void {
    const fromStatus = this.props.status.value;
    if (!canTransitionReturn(fromStatus, toStatus)) {
      throw new BusinessRuleError(`Cannot transition return from "${fromStatus}" to "${toStatus}"`);
    }
    this.props.status = ReturnStatus.from(toStatus);
    this.addDomainEvent(
      new ReturnTransitioned(
        { eventId, aggregateId: this.id, occurredAt },
        {
          orderRef: this.props.orderRef,
          type: EVENT_TYPE_BY_STATUS[toStatus],
          fromStatus,
          toStatus,
        },
      ),
    );
  }

  approve(eventId: string, occurredAt: Date, note?: string): void {
    this.transition("approved", eventId, occurredAt);
    this.props.approval = ReturnApproval.approve(occurredAt, note);
    this.recordAttempt("approval", "succeeded", occurredAt);
  }

  reject(eventId: string, occurredAt: Date, note?: string): void {
    this.transition("rejected", eventId, occurredAt);
    this.props.approval = ReturnApproval.reject(occurredAt, note);
    this.recordAttempt("approval", "failed", occurredAt, note);
  }

  generateRma(rmaNumber: string, eventId: string, occurredAt: Date): void {
    this.props.rmaNumber = rmaNumber;
    this.transition("rma_generated", eventId, occurredAt);
    this.recordAttempt("rma", "succeeded", occurredAt, rmaNumber);
  }

  /**
   * Staff attest, by name and time, that the returned package physically arrived. The ONLY writer of manual receipt
   * evidence (`receipt_evidence`), the only evidence that may back a restock.
   *
   * - `rma_generated` -> `package_received` with a fresh manual receipt: `"recorded"`;
   * - a manual receipt already stored with the same facts (same trimmed note), in ANY status: `"replayed"` (nothing is
   *   written, no event, no attempt); a different note conflicts (409);
   * - `package_received` / `inspection_completed` whose receipt is legacy or missing (a pre-wave or bypassed state):
   *   `"reattested"` (evidence only, no transition, `attestedFor: "legacy_state"`). A legacy receipt is never rewritten
   *   into proof by itself: only this explicit staff attestation produces manual evidence.
   */
  markReceived(
    input: { readonly actorId: string; readonly note?: string },
    eventId: string,
    occurredAt: Date,
  ): ReceiptOutcome {
    const actorId = requireActor(input.actorId);
    const note = requireNote(input.note);
    const existing = this.props.receipt;
    if (existing?.isManual === true) {
      if (existing.hasSameManualFacts(note)) return "replayed";
      throw new BusinessRuleError(
        "A manual receipt with a different note is already recorded for this return",
      );
    }
    const status = this.props.status.value;
    if (status === "rma_generated") {
      // a receipt stored at rma_generated (a manual one with other facts is rejected above; a legacy one lands here) is a
      // conflicting state: the prescribed re-attestation only exists in package_received / inspection_completed
      if (existing !== undefined) {
        throw new BusinessRuleError(
          "A receipt is already stored for a return that has not been received; it cannot be replaced",
        );
      }
      const receipt = ReturnReceipt.manual({ actorId, at: occurredAt, note });
      if (!receipt.ok) throw receipt.error;
      this.transition("package_received", eventId, occurredAt);
      this.props.receipt = receipt.value;
      this.recordAttempt("receive", "succeeded", occurredAt, `manual:${this.id.toString()}`);
      return "recorded";
    }
    if (status === "package_received" || status === "inspection_completed") {
      const receipt = ReturnReceipt.manual({
        actorId,
        at: occurredAt,
        note,
        attestedFor: "legacy_state",
      });
      if (!receipt.ok) throw receipt.error;
      this.props.receipt = receipt.value;
      this.recordAttempt(
        "receive",
        "succeeded",
        occurredAt,
        `manual-reattest:${this.id.toString()}`,
      );
      return "reattested";
    }
    throw new BusinessRuleError(`Cannot record a receipt for a return in status "${status}"`);
  }

  /** Whether this exact manual receipt request is already recorded (checked BEFORE a stale `expectedVersion` is refused). */
  isReceiptReplay(input: { readonly actorId: string; readonly note?: string }): boolean {
    const note = normalizeNote(input.note);
    return (
      note.ok &&
      typeof input.actorId === "string" &&
      NON_BLANK.test(input.actorId) &&
      this.props.receipt?.hasSameManualFacts(note.value) === true
    );
  }

  /**
   * The kept `/receive` route: an UNVERIFIED staff callback. Writes a `legacy_staff_receipt` (never manual evidence,
   * never satisfies a restock) and walks `rma_generated` -> `package_received`. Every precondition is checked BEFORE the
   * first mutation: only a return with no receipt at all may receive (an existing receipt is evidence nobody may
   * overwrite here; replacing it is the explicit manual re-attestation's job, in the two states that allow it). The
   * dedup attempt is an unambiguous namespaced tuple (see {@link legacyCallbackReference}).
   */
  receiveLegacy(
    actorId: string,
    source: string,
    callbackId: string,
    eventId: string,
    occurredAt: Date,
  ): void {
    const receipt = ReturnReceipt.legacyStaff({ actorId, at: occurredAt, source, callbackId });
    if (!receipt.ok) throw receipt.error;
    const status = this.props.status.value;
    if (status !== "rma_generated") {
      throw new BusinessRuleError(
        `Cannot transition return from "${status}" to "package_received"`,
      );
    }
    if (this.props.receipt !== undefined) {
      throw new BusinessRuleError(
        "A receipt is already stored for a return that has not been received; it cannot be overwritten",
      );
    }
    this.recordAttempt(
      "warehouse_callback",
      "succeeded",
      occurredAt,
      legacyCallbackReference(source, callbackId),
    );
    this.transition("package_received", eventId, occurredAt);
    this.props.receipt = receipt.value;
    this.recordAttempt("receive", "succeeded", occurredAt);
  }

  /**
   * Whether this legacy callback was already processed:
   * - `replayed`: its exact new-format reference is stored (a pure function of the pair, whatever the receipt is now:
   *   still exact after the staff upgraded the receipt to a manual one);
   * - `ambiguous`: a genuinely pre-wave `source:callbackId` attempt spells it, but that old encoding has several valid
   *   splits, so equality can never be inferred (the caller must refuse, not guess);
   * - `none`: neither.
   * The exact new key is compared first, then the old spelling with no prefix exclusion (the alphabets are disjoint).
   */
  legacyCallbackState(source: string, callbackId: string): "replayed" | "ambiguous" | "none" {
    const exact = legacyCallbackReference(source, callbackId);
    const old = `${source}:${callbackId}`;
    let ambiguous = false;
    for (const attempt of this.props.attempts) {
      if (
        attempt.kind !== "warehouse_callback" ||
        attempt.outcome !== "succeeded" ||
        attempt.reference === undefined
      ) {
        continue;
      }
      if (attempt.reference === exact) return "replayed";
      // The old spelling is compared with NO prefix exclusion: a pre-wave key was a raw `source:callbackId` of arbitrary
      // strings, so it may itself begin with the new namespace's text. The alphabets are disjoint (every old key holds a
      // raw colon, no new key does), so this can never match a new-format reference.
      if (attempt.reference === old) {
        if (old.split(":").length === 2) return "replayed"; // exactly one colon: one possible split, so exact
        ambiguous = true;
      }
    }
    return ambiguous ? "ambiguous" : "none";
  }

  /**
   * What the stored inspections amount to, per stored line (never per array length). A line is `full` only when it has
   * EXACTLY ONE entry carrying an authenticated actor and the line's whole quantity and every sibling entry agrees on the
   * result; `legacy` = entries exist but none is full (pre-wave); `conflict` = duplicate full entries, disagreeing
   * results or a duplicated stored line; `missing` = no entry. Entries naming no line are `unknownRefs`: reviewed, never
   * coverage. Entries match a line by canonical (case-insensitive uuid) reference.
   */
  inspectionCoverage(): InspectionCoverage {
    const keys = this.props.items.map((line) => canonicalRef(line.orderItemRef));
    const lines = this.props.items.map((line, index): InspectionLineEvidence => {
      const key = keys[index] as string;
      return this.lineEvidence(line, keys.filter((other) => other === key).length > 1);
    });
    const known = new Set(keys);
    const unknownRefs = [
      ...new Set(
        this.props.inspections
          .filter((entry) => !known.has(canonicalRef(entry.itemRef)))
          .map((entry) => entry.itemRef),
      ),
    ];
    const review = unknownRefs.length > 0 || lines.some((line) => line.state === "review");
    return {
      lines,
      unknownRefs,
      review,
      complete: !review && lines.every((line) => line.state === "full"),
    };
  }

  /**
   * The evidence of ONE line. Only three histories are unambiguous: nothing; ONE entry (full, or a pre-wave one missing
   * its actor and/or quantity, to be attested); or such ONE missing-evidence predecessor followed by its matching
   * (same result) explicit full attestation. Everything else — a duplicated stored line, more entries, two fulls, a
   * sibling that disagrees, an entry whose recorded quantity is not the line's — is `review`: never coverage, and never
   * a projected pass.
   */
  private lineEvidence(line: ReturnItem, duplicatedLine: boolean): InspectionLineEvidence {
    const key = canonicalRef(line.orderItemRef);
    const entries = this.props.inspections.filter((entry) => canonicalRef(entry.itemRef) === key);
    const review: InspectionLineEvidence = { itemRef: line.orderItemRef, state: "review" };
    if (duplicatedLine) return review;
    if (entries.length === 0) return { itemRef: line.orderItemRef, state: "missing" };
    const contradicts = entries.some(
      (entry) => entry.confirmedQuantity !== undefined && entry.confirmedQuantity !== line.quantity,
    );
    if (contradicts || entries.length > 2) return review;

    const [first, second] = entries as [ReturnInspection, ReturnInspection | undefined];
    const basis = (entry: ReturnInspection, state: "full" | "legacy"): InspectionLineEvidence => ({
      itemRef: line.orderItemRef,
      state,
      passed: entry.passed,
      note: entry.note,
      ...(entry.actorId === undefined ? {} : { actorId: entry.actorId }),
      ...(entry.confirmedQuantity === undefined
        ? {}
        : { confirmedQuantity: entry.confirmedQuantity }),
      at: entry.occurredAt,
    });
    if (second === undefined) {
      return ReturnRequest.isFullEvidence(first, line)
        ? basis(first, "full")
        : basis(first, "legacy");
    }
    // the one allowed pair: a missing-evidence predecessor and its matching explicit full attestation
    if (
      !ReturnRequest.isFullEvidence(first, line) &&
      ReturnRequest.isFullEvidence(second, line) &&
      first.passed === second.passed
    ) {
      return basis(second, "full");
    }
    return review;
  }

  private static isFullEvidence(entry: ReturnInspection, line: ReturnItem): boolean {
    return (
      entry.actorId !== undefined &&
      NON_BLANK.test(entry.actorId) &&
      entry.confirmedQuantity === line.quantity
    );
  }

  /** The refusal for ambiguous inspection history: raised before anything is mutated. */
  private reviewRefusal(coverage: InspectionCoverage): ReturnRefusalError {
    const returnId = this.id.toString();
    const reasons = [
      ...coverage.lines
        .filter((line) => line.state === "review")
        .map((line) => ({
          code: "INSPECTION_AMBIGUOUS" as const,
          returnId,
          orderItemRef: line.itemRef,
        })),
      ...coverage.unknownRefs.map((ref) => ({
        code: "UNKNOWN_LINE" as const,
        returnId,
        orderItemRef: ref,
      })),
    ];
    return new ReturnRefusalError(
      "RETURN_REVIEW_REQUIRED",
      "the inspection history of this return is ambiguous and needs a manual review",
      { details: { orderRef: this.props.orderRef, reasons } },
    );
  }

  /** Validates one inspection request against this return: the stored line it names and the facts it asserts. */
  private checkedInspection(input: RecordInspectionInput): {
    readonly line: ReturnItem;
    readonly note: string | undefined;
  } {
    const wanted = canonicalRef(typeof input.itemRef === "string" ? input.itemRef : "");
    const line = this.props.items.find(
      (candidate) => canonicalRef(candidate.orderItemRef) === wanted,
    );
    if (line === undefined) {
      throw invalid("itemRef", "is not a line of this return");
    }
    if (
      typeof input.confirmedQuantity !== "number" ||
      !Number.isSafeInteger(input.confirmedQuantity) ||
      input.confirmedQuantity !== line.quantity
    ) {
      throw invalid(
        "confirmedQuantity",
        `must equal the full requested quantity of the line (${line.quantity})`,
      );
    }
    requireActor(input.actorId);
    return { line, note: requireNote(input.note) };
  }

  /** Whether this exact inspection is already recorded in full (checked BEFORE a stale `expectedVersion` is refused). */
  isInspectionReplay(input: RecordInspectionInput): boolean {
    try {
      const { line, note } = this.checkedInspection(input);
      if (this.inspectionCoverage().review) return false;
      const evidence = this.lineEvidence(line, this.isDuplicatedLine(line));
      return (
        evidence.state === "full" && evidence.passed === input.passed && evidence.note === note
      );
    } catch {
      return false;
    }
  }

  private isDuplicatedLine(line: ReturnItem): boolean {
    const key = canonicalRef(line.orderItemRef);
    return this.props.items.filter((other) => canonicalRef(other.orderItemRef) === key).length > 1;
  }

  /**
   * Records ONE line's inspection: the full requested quantity physically received and assessed by the named staff
   * member (`confirmedQuantity` must equal the line quantity; a partial or mixed line is never recorded as a whole).
   *
   * - the same complete facts again (same result and trimmed note): `{changed:false}`, nothing written, in any status
   *   (also after auto-completion); changed facts conflict (`RETURN_INSPECTION_CONFLICT`, carrying what is stored);
   * - a stored entry lacking actor or full quantity (pre-wave) is re-attested by appending a NEW authenticated entry with
   *   its own time; the prior entry is preserved and the result may not differ (a stored fail is never flipped to pass);
   * - a line with no entry is entered, in `package_received` AND in a bypassed `inspection_completed`;
   * - when every stored line then carries unique full evidence and the return is still `package_received`, it moves to
   *   `inspection_completed` exactly once, in this same change (`completed: true`).
   */
  recordInspection(
    input: RecordInspectionInput,
    eventId: string,
    occurredAt: Date,
  ): { readonly changed: boolean; readonly completed: boolean } {
    const { line, note } = this.checkedInspection(input);
    // ambiguous history ANYWHERE on the return (this line, another line, an entry naming no line) is a review, refused
    // before anything is written, so no confirmation can ever complete or extend it
    const coverage = this.inspectionCoverage();
    if (coverage.review) throw this.reviewRefusal(coverage);
    const evidence = this.lineEvidence(line, this.isDuplicatedLine(line));
    const stored = { passed: evidence.passed, note: evidence.note ?? null };
    const conflict = (): ReturnRefusalError =>
      new ReturnRefusalError(
        "RETURN_INSPECTION_CONFLICT",
        "this line already has a different inspection result",
        { details: { itemRef: line.orderItemRef, stored } },
      );

    if (evidence.state === "full") {
      if (evidence.passed === input.passed && evidence.note === note) {
        return { changed: false, completed: false };
      }
      throw conflict();
    }
    if (evidence.state === "legacy" && evidence.passed !== input.passed) throw conflict();

    const status = this.props.status.value;
    if (status !== "package_received" && status !== "inspection_completed") {
      throw new BusinessRuleError(`Cannot record an inspection for a return in status "${status}"`);
    }

    const suffix = evidence.state === "legacy" ? ":attested" : "";
    this.props.inspections.push(
      ReturnInspection.create(
        UniqueEntityId.from(
          deterministicUuid(
            `${this.id.toString()}:inspection:${canonicalRef(line.orderItemRef)}${suffix}`,
          ),
        ),
        line.orderItemRef,
        input.passed,
        occurredAt,
        note,
        { actorId: input.actorId, confirmedQuantity: input.confirmedQuantity },
      ),
    );
    this.recordAttempt("inspection", "succeeded", occurredAt, line.orderItemRef);

    if (status === "package_received" && this.inspectionCoverage().complete) {
      this.transition("inspection_completed", eventId, occurredAt);
      return { changed: true, completed: true };
    }
    return { changed: true, completed: false };
  }

  /**
   * Records each accepted line's disposition and moves to `items_accepted`. STRICT, and nothing changes on a refusal:
   * status `inspection_completed`; exactly one disposition per stored line by canonical reference (no unknown, no
   * duplicate, none missing: 422 `items.<i>`); every line carries full inspection evidence, and a `restock` line also
   * needs a MANUAL receipt (`RETURN_EVIDENCE_MISSING`, `details.missing`; a legacy receipt never counts, and an
   * acceptance without any restock does not need a receipt); a `restock` line must have passed inspection (422).
   */
  validateAcceptance(
    dispositions: readonly {
      readonly orderItemRef: string;
      readonly disposition: ReturnDisposition;
    }[],
  ): void {
    const status = this.props.status.value;
    if (status !== "inspection_completed") {
      throw new BusinessRuleError(`Cannot transition return from "${status}" to "items_accepted"`);
    }

    // ambiguous inspection history (including a bypassed `inspection_completed`) is refused before anything is touched
    const reviewCoverage = this.inspectionCoverage();
    if (reviewCoverage.review) throw this.reviewRefusal(reviewCoverage);

    const issues: FieldIssue[] = [];
    const lineKeys = this.props.items.map((line) => canonicalRef(line.orderItemRef));
    const chosen = new Map<
      string,
      { readonly disposition: ReturnDisposition; readonly index: number }
    >();
    dispositions.forEach((entry, index) => {
      const key = canonicalRef(entry.orderItemRef);
      if (!lineKeys.includes(key)) {
        issues.push({ field: `items.${index}`, message: "is not a line of this return" });
      } else if (chosen.has(key)) {
        issues.push({
          field: `items.${index}`,
          message: "repeats a line that already has a disposition",
        });
      } else {
        chosen.set(key, { disposition: entry.disposition, index });
      }
    });
    this.props.items.forEach((line, position) => {
      if (!chosen.has(lineKeys[position] as string)) {
        issues.push({
          field: "items",
          message: `missing a disposition for line ${line.orderItemRef}`,
        });
      }
    });
    if (issues.length > 0) throw new ValidationError("Invalid accept decision", issues);

    const restocks = this.props.items.filter(
      (line) => chosen.get(canonicalRef(line.orderItemRef))?.disposition.value === "restock",
    );
    const coverage = reviewCoverage;
    const missing: MissingEvidence[] = [];
    if (restocks.length > 0 && this.props.receipt?.isManual !== true)
      missing.push({ kind: "receipt" });
    for (const line of coverage.lines) {
      if (line.state !== "full") missing.push({ kind: "inspection", itemRef: line.itemRef });
    }
    if (missing.length > 0) {
      throw new ReturnRefusalError(
        "RETURN_EVIDENCE_MISSING",
        "the receipt or inspection evidence this decision needs is missing",
        { details: { missing } },
      );
    }

    for (const line of restocks) {
      const key = canonicalRef(line.orderItemRef);
      const evidence = coverage.lines.find((entry) => canonicalRef(entry.itemRef) === key);
      if (evidence?.passed !== true) {
        issues.push({
          field: `items.${chosen.get(key)?.index ?? 0}`,
          message: "a line that failed inspection cannot be restocked",
        });
      }
    }
    if (issues.length > 0) throw new ValidationError("Invalid accept decision", issues);
  }

  acceptItems(
    dispositions: readonly {
      readonly orderItemRef: string;
      readonly disposition: ReturnDisposition;
    }[],
    eventId: string,
    occurredAt: Date,
    decision?: AcceptDecision,
  ): void {
    this.validateAcceptance(dispositions);
    const chosen = new Map(dispositions.map((entry) => [canonicalRef(entry.orderItemRef), entry]));
    for (const line of this.props.items) {
      const entry = chosen.get(canonicalRef(line.orderItemRef));
      if (entry !== undefined) line.setDisposition(entry.disposition);
    }
    this.transition("items_accepted", eventId, occurredAt);
    if (decision !== undefined) {
      this.props.acceptDecision = decision;
      this.props.storedDecision = { ...this.props.storedDecision, accept: decision.toStored() };
    }
    this.recordAttempt("accept", "succeeded", occurredAt);
  }

  /**
   * Rejects the inspected items (`inspection_completed` -> `items_rejected`, no stock effect). With an `actorId` the
   * rejection (who, when, the trimmed note) is stored in `decision.reject`. Never invents receipt or inspection evidence.
   */
  rejectItems(note: string | undefined, eventId: string, occurredAt: Date, actorId?: string): void {
    const text = requireNote(note);
    const rejectedBy = actorId === undefined ? undefined : requireActor(actorId);
    this.transition("items_rejected", eventId, occurredAt);
    if (rejectedBy !== undefined) {
      this.props.storedDecision = {
        ...this.props.storedDecision,
        reject: ReturnRejection.create(rejectedBy, occurredAt, text).toStored(),
      };
    }
    this.recordAttempt("accept", "failed", occurredAt, text);
  }

  /** Whether a rejection with this (trimmed) note is already recorded (checked BEFORE a stale `expectedVersion` is refused). */
  isRejectionReplay(note?: string): boolean {
    const normalized = normalizeNote(note);
    if (
      !normalized.ok ||
      this.rejection === undefined ||
      this.rejection.note !== normalized.value
    ) {
      return false;
    }
    // A stored `reject` key alone proves nothing (a stray key in a non-rejected state is not a rejection). It is a
    // recorded rejection only when the return really is rejected, or was closed after the rejection happened (the failed
    // accept attempt is that evidence).
    const status = this.props.status.value;
    if (status === "items_rejected") return true;
    return (
      status === "closed" &&
      this.props.attempts.some(
        (attempt) => attempt.kind === "accept" && attempt.outcome === "failed",
      )
    );
  }

  /** Records the chosen resolution (refund/replacement/repair) and transitions accordingly. */
  decideResolution(decision: RefundDecision, eventId: string, occurredAt: Date): void {
    this.props.refundDecision = decision;
    this.transition(RESOLUTION_STATUS_BY_OUTCOME[decision.outcome], eventId, occurredAt);
    this.recordAttempt("resolution", "succeeded", occurredAt, decision.outcome);
  }

  /**
   * Someone asked for the decided refund to be sent (again): stored BEFORE the money, with the number of the attempt it
   * is about to send, so a close at the same moment can see it. `notPaidNote` is their word that an earlier, unproven
   * failure really paid nothing; those are only ever added.
   */
  recordRefundFinish(
    actorId: string,
    occurredAt: Date,
    attempt: number,
    notPaidNote?: string,
  ): void {
    const by = requireActor(actorId);
    const note = requireNote(notPaidNote);
    if (this.props.status.value !== "refund_requested") {
      throw new BusinessRuleError(
        `Cannot send the refund of a return that is "${this.props.status.value}"`,
      );
    }
    const at = occurredAt.toISOString();
    const said = this.props.storedDecision["refundNotPaid"];
    this.props.storedDecision = {
      ...this.props.storedDecision,
      refundFinish: { actorId: by, at, attempt },
      ...(note === undefined
        ? {}
        : {
            refundNotPaid: [
              ...(Array.isArray(said) ? (said as unknown[]) : []),
              { actorId: by, at, note },
            ],
          }),
    };
  }

  /**
   * Whether someone started sending the refund less than a minute ago and what became of it is not recorded yet.
   * `recorded` is what Payments holds for this return: how many refunds, and the key of one still open. A start is over
   * once its own attempt is there and nothing is open; an earlier refused attempt says nothing about it.
   */
  refundMayBeOnItsWay(
    recorded: { readonly attempts: number; readonly openKey: string | null },
    now: Date,
  ): boolean {
    const starts = this.props.attempts
      .filter((entry) => entry.kind === "resolution")
      .map((entry) => ({ at: entry.occurredAt.getTime(), attempt: 0 }));
    const finish = this.props.storedDecision["refundFinish"] as
      { readonly at?: unknown; readonly attempt?: unknown } | undefined;
    if (finish !== undefined) {
      starts.push({ at: Date.parse(String(finish.at)), attempt: Number(finish.attempt) });
    }
    return starts.some(
      (start) =>
        now.getTime() - start.at < REFUND_START_HOLD_MS &&
        !(recorded.openKey === null && recorded.attempts > start.attempt),
    );
  }

  /** Closes a return whose decided refund was never paid: a person's decision, stored with their reason. */
  closeWithoutRefund(actorId: string, note: string, eventId: string, occurredAt: Date): void {
    const closed = {
      actorId: requireActor(actorId),
      note: requireNote(note),
      at: occurredAt.toISOString(),
    };
    this.transition("closed", eventId, occurredAt);
    this.props.storedDecision = { ...this.props.storedDecision, closedWithoutRefund: closed };
  }

  close(eventId: string, occurredAt: Date): void {
    this.transition("closed", eventId, occurredAt);
  }

  private recordAttempt(
    kind: ReturnAttemptKind,
    outcome: ReturnAttemptOutcome,
    occurredAt: Date,
    reference?: string,
  ): void {
    this.props.attempts.push(
      ReturnAttempt.create(
        UniqueEntityId.from(attemptIdFor(this.id.toString(), this.props.attempts.length)),
        kind,
        outcome,
        occurredAt,
        reference,
      ),
    );
  }

  get orderRef(): string {
    return this.props.orderRef;
  }

  get items(): readonly ReturnItem[] {
    return this.props.items;
  }

  get status(): ReturnStatus {
    return this.props.status;
  }

  /** The append-only lifecycle-attempt log (persisted verbatim). */
  get attempts(): readonly ReturnAttempt[] {
    return this.props.attempts;
  }

  /** The append-only per-item inspection log (persisted verbatim). */
  get inspections(): readonly ReturnInspection[] {
    return this.props.inspections;
  }

  get approval(): ReturnApproval | undefined {
    return this.props.approval;
  }

  get rmaNumber(): string | undefined {
    return this.props.rmaNumber;
  }

  get refundDecision(): RefundDecision | undefined {
    return this.props.refundDecision;
  }

  /** When the request was opened (`undefined` only for an aggregate that was never persisted with a clock). */
  get createdAt(): Date | undefined {
    return this.props.createdAt;
  }

  /** The durable create-replay key and digest; `undefined` for an unkeyed legacy create. */
  get submission(): ReturnSubmission | undefined {
    return this.props.submission;
  }

  get acceptDecision(): AcceptDecision | undefined {
    return this.props.acceptDecision;
  }

  /** Raw stored `decision` column (`{}` = unset). T2b reads/writes only its `reject` key; the accept decision is T3's. */
  get storedDecision(): StoredJsonObject {
    return this.props.storedDecision;
  }

  /** The recorded receipt (`manual_receipt` or the unverified `legacy_staff_receipt`); `undefined` = no evidence. */
  get receipt(): ReturnReceipt | undefined {
    return this.props.receipt;
  }

  /** The `receipt_evidence` column as stored (`{}` = none). */
  get storedReceiptEvidence(): StoredJsonObject {
    return (this.props.receipt?.toStored() ?? {}) as StoredJsonObject;
  }

  /** Who rejected the items and why; `undefined` when absent or when the stored `reject` key is not a well-formed rejection. */
  get rejection(): ReturnRejection | undefined {
    return ReturnRejection.fromStored(this.props.storedDecision["reject"]);
  }
}
