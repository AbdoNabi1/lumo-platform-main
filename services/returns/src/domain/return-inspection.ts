import { Entity, type UniqueEntityId } from "@platform/domain";

interface ReturnInspectionProps {
  readonly itemRef: string;
  readonly passed: boolean;
  readonly note?: string;
  readonly occurredAt: Date;
  readonly actorId?: string;
  readonly confirmedQuantity?: number;
}

/**
 * The facts only an authenticated inspector can attest: who looked, and how many units of the line they assessed. Each
 * is independently optional so a stored entry that carries only one of them reads back exactly as stored (it is still
 * not full evidence).
 */
export interface InspectionEvidence {
  readonly actorId?: string;
  readonly confirmedQuantity?: number;
}

/**
 * One inspection entry of a line. Entries written before wave 3b-1b-3 carry neither `actorId` nor `confirmedQuantity`
 * (the entry exists but proves nothing about who inspected how much); a later authenticated attestation is a NEW entry
 * that carries both and its own time, so the prior fact is preserved, never rewritten.
 */
export class ReturnInspection extends Entity<ReturnInspectionProps> {
  static create(
    id: UniqueEntityId,
    itemRef: string,
    passed: boolean,
    occurredAt: Date,
    note?: string,
    evidence?: InspectionEvidence,
  ): ReturnInspection {
    return new ReturnInspection(
      {
        itemRef,
        passed,
        note,
        occurredAt,
        ...(evidence?.actorId === undefined ? {} : { actorId: evidence.actorId }),
        ...(evidence?.confirmedQuantity === undefined
          ? {}
          : { confirmedQuantity: evidence.confirmedQuantity }),
      },
      id,
    );
  }

  get itemRef(): string {
    return this.props.itemRef;
  }

  get passed(): boolean {
    return this.props.passed;
  }

  get note(): string | undefined {
    return this.props.note;
  }

  get occurredAt(): Date {
    return this.props.occurredAt;
  }

  /** The authenticated inspector; `undefined` for a pre-wave entry. */
  get actorId(): string | undefined {
    return this.props.actorId;
  }

  /** The unit count the inspector confirmed assessing; `undefined` for a pre-wave entry. */
  get confirmedQuantity(): number | undefined {
    return this.props.confirmedQuantity;
  }
}
