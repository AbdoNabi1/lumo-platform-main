import { ValueObject } from "@platform/domain";

interface ReturnRejectionProps {
  readonly actorId: string;
  readonly decidedAt: Date;
  readonly note?: string;
}

/** The stored shape under `decision.reject` (`decision` is the JSONB column that also holds T3's accept decision). */
export interface StoredReturnRejection {
  readonly actorId: string;
  readonly decidedAt: string;
  readonly note?: string;
}

/** Who rejected the inspected items, when, and why. Records nothing else: a rejection invents no receipt or inspection. */
export class ReturnRejection extends ValueObject<ReturnRejectionProps> {
  static create(actorId: string, decidedAt: Date, note?: string): ReturnRejection {
    return new ReturnRejection({ actorId, decidedAt, ...(note === undefined ? {} : { note }) });
  }

  /**
   * Reads `decision.reject` leniently: anything that is not a well-formed rejection is simply "no rejection" (the opaque
   * stored key never throws, and never counts as an affirmative rejection either).
   */
  static fromStored(value: unknown): ReturnRejection | undefined {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const { actorId, decidedAt, note } = value as Record<string, unknown>;
    if (typeof actorId !== "string" || !/\S/.test(actorId) || typeof decidedAt !== "string") {
      return undefined;
    }
    const at = new Date(decidedAt);
    if (Number.isNaN(at.getTime()) || at.toISOString() !== decidedAt) return undefined;
    if (note !== undefined && typeof note !== "string") return undefined;
    return ReturnRejection.create(actorId, at, note);
  }

  toStored(): StoredReturnRejection {
    return {
      actorId: this.props.actorId,
      decidedAt: this.props.decidedAt.toISOString(),
      ...(this.props.note === undefined ? {} : { note: this.props.note }),
    };
  }

  get actorId(): string {
    return this.props.actorId;
  }

  get decidedAt(): Date {
    return this.props.decidedAt;
  }

  get note(): string | undefined {
    return this.props.note;
  }
}
