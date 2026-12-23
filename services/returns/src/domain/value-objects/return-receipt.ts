import { ValueObject } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";
import { ValidationError } from "@platform/utils";

export type ReturnReceiptKind = "manual_receipt" | "legacy_staff_receipt";

export const RECEIPT_NOTE_MAX_LENGTH = 500;

/** The exact JSON stored in `returns.return_requests.receipt_evidence` (`{}` = no receipt). */
export interface StoredReturnReceipt {
  readonly kind: ReturnReceiptKind;
  readonly actorId: string;
  readonly at: string;
  readonly note?: string;
  readonly source?: string;
  readonly callbackId?: string;
  readonly attestedFor?: "legacy_state";
}

interface ReturnReceiptProps {
  readonly kind: ReturnReceiptKind;
  readonly actorId: string;
  readonly at: Date;
  readonly note?: string;
  readonly source?: string;
  readonly callbackId?: string;
  readonly attestedFor?: "legacy_state";
}

const NON_BLANK = /\S/;
const KEYS = new Set(["kind", "actorId", "at", "note", "source", "callbackId", "attestedFor"]);

function invalid(field: string, message: string): ValidationError {
  return new ValidationError("Invalid return receipt", [{ field, message }]);
}

/** A text fact the staff typed: trimmed, 1..500, absent stays absent (a blank string is refused, never kept). */
export function normalizeNote(
  note: string | undefined,
): Result<string | undefined, ValidationError> {
  if (note === undefined) return ok(undefined);
  const trimmed = note.trim();
  if (trimmed.length === 0) return err(invalid("note", "must not be blank"));
  if (trimmed.length > RECEIPT_NOTE_MAX_LENGTH) {
    return err(invalid("note", `must be at most ${RECEIPT_NOTE_MAX_LENGTH} characters`));
  }
  return ok(trimmed);
}

function validActor(actorId: string): boolean {
  return typeof actorId === "string" && NON_BLANK.test(actorId);
}

function validInstant(at: Date): boolean {
  return at instanceof Date && !Number.isNaN(at.getTime());
}

/**
 * The evidence that a returned package physically arrived, stored solely in `receipt_evidence`.
 *
 * - `manual_receipt`: an authenticated staff member attested it through `mark-received` (the only evidence that may
 *   back a restock). It may carry `attestedFor: "legacy_state"` when it re-attests a pre-wave return.
 * - `legacy_staff_receipt`: the kept `/receive` route (an unverified staff callback; `source`/`callbackId` are the
 *   caller's strings). It NEVER satisfies a restock and no input can turn it into a manual receipt.
 */
export class ReturnReceipt extends ValueObject<ReturnReceiptProps> {
  static manual(input: {
    readonly actorId: string;
    readonly at: Date;
    readonly note?: string;
    readonly attestedFor?: "legacy_state";
  }): Result<ReturnReceipt, ValidationError> {
    if (!validActor(input.actorId)) return err(invalid("actorId", "must not be blank"));
    if (!validInstant(input.at)) return err(invalid("at", "must be a valid time"));
    const note = normalizeNote(input.note);
    if (!note.ok) return err(note.error);
    return ok(
      new ReturnReceipt({
        kind: "manual_receipt",
        actorId: input.actorId,
        at: input.at,
        ...(note.value === undefined ? {} : { note: note.value }),
        ...(input.attestedFor === undefined ? {} : { attestedFor: input.attestedFor }),
      }),
    );
  }

  static legacyStaff(input: {
    readonly actorId: string;
    readonly at: Date;
    readonly source: string;
    readonly callbackId: string;
  }): Result<ReturnReceipt, ValidationError> {
    if (!validActor(input.actorId)) return err(invalid("actorId", "must not be blank"));
    if (!validInstant(input.at)) return err(invalid("at", "must be a valid time"));
    if (!NON_BLANK.test(input.source)) return err(invalid("source", "must not be blank"));
    if (!NON_BLANK.test(input.callbackId)) return err(invalid("callbackId", "must not be blank"));
    return ok(
      new ReturnReceipt({
        kind: "legacy_staff_receipt",
        actorId: input.actorId,
        at: input.at,
        source: input.source,
        callbackId: input.callbackId,
      }),
    );
  }

  /**
   * Reads the stored column. `{}` is "no receipt" (`undefined`). Anything else must be EXACTLY a receipt of one of the two
   * kinds (no unknown key, a time that round-trips through `toISOString`, no manual-only field on a legacy receipt and
   * vice versa): a malformed value is refused, never completed, so a corrupt row can neither satisfy nor hide a receipt.
   */
  static fromStored(value: unknown): Result<ReturnReceipt | undefined, ValidationError> {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return err(invalid("receiptEvidence", "must be a JSON object"));
    }
    const stored = value as Record<string, unknown>;
    const keys = Object.keys(stored);
    if (keys.length === 0) return ok(undefined);
    if (keys.some((key) => !KEYS.has(key))) {
      return err(invalid("receiptEvidence", "has an unknown field"));
    }
    const { kind, actorId, at, note, source, callbackId, attestedFor } = stored;
    const when = typeof at === "string" ? new Date(at) : undefined;
    if (
      typeof actorId !== "string" ||
      !validActor(actorId) ||
      when === undefined ||
      Number.isNaN(when.getTime()) ||
      when.toISOString() !== at
    ) {
      return err(invalid("receiptEvidence", "has an invalid actor or time"));
    }
    if (kind === "manual_receipt") {
      if (source !== undefined || callbackId !== undefined) {
        return err(invalid("receiptEvidence", "a manual receipt carries no callback"));
      }
      if (attestedFor !== undefined && attestedFor !== "legacy_state") {
        return err(invalid("receiptEvidence", "has an invalid attestedFor"));
      }
      if (note !== undefined && (typeof note !== "string" || note.trim() !== note)) {
        return err(invalid("receiptEvidence", "has an invalid note"));
      }
      return ReturnReceipt.manual({
        actorId,
        at: when,
        ...(note === undefined ? {} : { note }),
        ...(attestedFor === undefined ? {} : { attestedFor }),
      });
    }
    if (kind === "legacy_staff_receipt") {
      if (note !== undefined || attestedFor !== undefined) {
        return err(
          invalid("receiptEvidence", "a legacy receipt carries neither note nor attestation"),
        );
      }
      if (typeof source !== "string" || typeof callbackId !== "string") {
        return err(invalid("receiptEvidence", "a legacy receipt needs source and callbackId"));
      }
      return ReturnReceipt.legacyStaff({ actorId, at: when, source, callbackId });
    }
    return err(invalid("receiptEvidence", "has an unknown kind"));
  }

  /** The stored JSON (the only persisted representation). */
  toStored(): StoredReturnReceipt {
    return {
      kind: this.props.kind,
      actorId: this.props.actorId,
      at: this.props.at.toISOString(),
      ...(this.props.note === undefined ? {} : { note: this.props.note }),
      ...(this.props.source === undefined ? {} : { source: this.props.source }),
      ...(this.props.callbackId === undefined ? {} : { callbackId: this.props.callbackId }),
      ...(this.props.attestedFor === undefined ? {} : { attestedFor: this.props.attestedFor }),
    };
  }

  /** True only for a staff-attested receipt: the evidence that may back a restock. */
  get isManual(): boolean {
    return this.props.kind === "manual_receipt";
  }

  /**
   * Whether a manual request with this (already trimmed or raw) note repeats THIS receipt's manual facts. A legacy
   * receipt has no manual facts, so nothing replays it.
   */
  hasSameManualFacts(note: string | undefined): boolean {
    if (!this.isManual) return false;
    const wanted = note === undefined ? undefined : note.trim();
    return this.props.note === wanted;
  }

  get kind(): ReturnReceiptKind {
    return this.props.kind;
  }

  get actorId(): string {
    return this.props.actorId;
  }

  get at(): Date {
    return this.props.at;
  }

  get note(): string | undefined {
    return this.props.note;
  }

  get source(): string | undefined {
    return this.props.source;
  }

  get callbackId(): string | undefined {
    return this.props.callbackId;
  }

  get attestedFor(): "legacy_state" | undefined {
    return this.props.attestedFor;
  }
}
