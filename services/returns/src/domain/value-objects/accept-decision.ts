import { createHash } from "node:crypto";
import { ValueObject } from "@platform/domain";
import { canonicalRef } from "../return-capacity";
import type { ReturnDispositionValue } from "./return-disposition";

export interface AcceptIntentLine {
  readonly orderItemRef: string;
  readonly disposition: ReturnDispositionValue;
  readonly itemId: string | null;
}

export type RestockOutcomeKind =
  "restocked" | "capped" | "no_recorded_deduction" | "no_stock_effect";
export interface ReturnLineOutcome {
  readonly orderItemRef: string;
  readonly disposition: ReturnDispositionValue;
  readonly requestedQuantity: number;
  readonly appliedQuantity: number;
  readonly outcome: RestockOutcomeKind;
  readonly itemId: string | null;
  readonly warehouseId: string | null;
}

function normalize(intent: readonly AcceptIntentLine[]): AcceptIntentLine[] {
  return intent
    .map((line) => ({
      orderItemRef: canonicalRef(line.orderItemRef),
      disposition: line.disposition,
      itemId: line.itemId === null ? null : canonicalRef(line.itemId),
    }))
    .sort((a, b) =>
      a.orderItemRef < b.orderItemRef ? -1 : a.orderItemRef > b.orderItemRef ? 1 : 0,
    );
}

interface AcceptDecisionProps {
  readonly actorId: string;
  readonly decidedAt: Date;
  readonly intent: readonly AcceptIntentLine[];
  readonly outcomes: readonly ReturnLineOutcome[];
}

export class AcceptDecision extends ValueObject<AcceptDecisionProps> {
  static create(
    actorId: string,
    decidedAt: Date,
    intent: readonly AcceptIntentLine[],
    outcomes: readonly ReturnLineOutcome[],
  ): AcceptDecision {
    return new AcceptDecision({
      actorId,
      decidedAt,
      intent: normalize(intent),
      outcomes: outcomes.map((line) => ({ ...line })),
    });
  }

  toStored(): Record<string, unknown> {
    return {
      actorId: this.actorId,
      decidedAt: this.decidedAt.toISOString(),
      intent: this.intent,
      intentDigest: this.intentDigest,
      outcomes: this.outcomes,
    };
  }

  get actorId(): string {
    return this.props.actorId;
  }
  get decidedAt(): Date {
    return this.props.decidedAt;
  }
  get intent(): readonly AcceptIntentLine[] {
    return this.props.intent;
  }
  get outcomes(): readonly ReturnLineOutcome[] {
    return this.props.outcomes;
  }
  get intentDigest(): string {
    return createHash("sha256").update(JSON.stringify(this.intent)).digest("hex");
  }
  matches(intent: readonly AcceptIntentLine[]): boolean {
    return (
      this.intentDigest ===
      createHash("sha256")
        .update(JSON.stringify(normalize(intent)))
        .digest("hex")
    );
  }
}
