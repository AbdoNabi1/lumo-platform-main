import { BusinessRuleError, Entity, type Money, type UniqueEntityId } from "@platform/domain";

/**
 * `pending` = reserved against `remaining()` but not yet PSP-confirmed; `completed` = PSP
 * confirmed; `failed` = PSP call failed, reservation released (excluded from `remaining()`).
 * Defaults to `completed` so every pre-existing call site (the legacy synchronous `refund()`,
 * and rehydration of already-completed rows) is unaffected — only the two-phase
 * `RefundPaymentLifecycle` path constructs a `pending` refund explicitly.
 */
export type RefundStatus = "pending" | "completed" | "failed";

/** How long after sending staff must wait before they may settle a refund the provider did not confirm. */
export const REFUND_SETTLE_AFTER_MS = 10 * 60 * 1000;
/** How long a reservation nobody sent keeps holding its amount (N5). */
export const REFUND_UNSENT_HOLD_MS = 60 * 1000;
const FAILURE_REASON_MAX = 500;

/** What {@link refundHoldsCapacity} reads: a domain {@link Refund} or a `payments.refunds` row. */
export interface RefundCapacityRow {
  readonly status: string;
  readonly occurredAt: Date;
  readonly sentAt?: Date | null;
}

/**
 * Does this refund still take its amount out of what can be refunded? The ONE rule every reader uses
 * (N5): `failed` no; `completed` yes; pending and sent yes; pending and never sent only while younger
 * than 60 s. A status it does not know holds, which is the safe side.
 */
export function refundHoldsCapacity(row: RefundCapacityRow, now: Date): boolean {
  if (row.status === "failed") return false;
  if (row.status !== "pending" || row.sentAt != null) return true;
  return now.getTime() - row.occurredAt.getTime() < REFUND_UNSENT_HOLD_MS;
}

/** When a refund was sent to the provider and how it was settled. */
export interface RefundSettlementFields {
  /** When the refund was claimed for sending; unset on a pending refund = never sent. */
  readonly sentAt?: Date;
  /** Staff settlement: when, who (principal id) and why. */
  readonly settledAt?: Date;
  readonly settledBy?: string;
  readonly settlementNote?: string;
  /** Why a `failed` refund is known unpaid. */
  readonly failureReason?: string;
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

interface RefundProps extends Mutable<RefundSettlementFields> {
  readonly amount: Money;
  readonly occurredAt: Date;
  status: RefundStatus;
  /**
   * Caller-supplied stable identity of the LOGICAL refund (Phase A.5, refund-idempotency
   * remediation) — distinct from `id` (a fresh generated id per genuinely-new reservation).
   * Optional: a refund created without one (every pre-A.5 call site, and the legacy synchronous
   * `refund()`) is simply never found by `PaymentIntent.requestRefund`'s idempotency lookup, so
   * behavior for those callers is unchanged.
   */
  readonly idempotencyKey?: string;
}

/** A refund issued against a captured payment intent (identity by id). */
export class Refund extends Entity<RefundProps> {
  static create(
    id: UniqueEntityId,
    amount: Money,
    occurredAt: Date,
    status: RefundStatus = "completed",
    idempotencyKey?: string,
    settlement: RefundSettlementFields = {},
  ): Refund {
    return new Refund({ ...settlement, amount, occurredAt, status, idempotencyKey }, id);
  }

  get amount(): Money {
    return this.props.amount;
  }

  get occurredAt(): Date {
    return this.props.occurredAt;
  }

  get status(): RefundStatus {
    return this.props.status;
  }

  get idempotencyKey(): string | undefined {
    return this.props.idempotencyKey;
  }

  get sentAt(): Date | undefined {
    return this.props.sentAt;
  }

  get settledAt(): Date | undefined {
    return this.props.settledAt;
  }

  get settledBy(): string | undefined {
    return this.props.settledBy;
  }

  get settlementNote(): string | undefined {
    return this.props.settlementNote;
  }

  get failureReason(): string | undefined {
    return this.props.failureReason;
  }

  /** Sent to the provider and not settled: it may or may not have been paid. */
  get isUnconfirmed(): boolean {
    return this.props.status === "pending" && this.props.sentAt !== undefined;
  }

  /** Whether staff may settle it now (M5). */
  canSettle(now: Date): boolean {
    const { sentAt } = this.props;
    return (
      this.isUnconfirmed &&
      sentAt !== undefined &&
      now.getTime() - sentAt.getTime() >= REFUND_SETTLE_AFTER_MS
    );
  }

  /** Stamps the one send of this refund (M3). */
  markSent(at: Date): void {
    if (this.props.status !== "pending" || this.props.sentAt !== undefined) {
      throw new BusinessRuleError(`Refund ${this.id.toString()} cannot be sent again`);
    }
    this.props.sentAt = at;
  }

  /** Staff decided it: who, why and when. The status is set by `markCompleted`/`markFailed`. */
  recordStaffSettlement(actorId: string, note: string, at: Date): void {
    this.props.settledBy = actorId;
    this.props.settlementNote = note;
    this.props.settledAt = at;
  }

  /** PSP confirmed the refund — settles the reservation. */
  markCompleted(): void {
    this.props.status = "completed";
  }

  /** PROVEN not paid — releases the reservation (`remaining()` excludes `failed` refunds). */
  markFailed(reason?: string): void {
    this.props.status = "failed";
    this.props.failureReason = reason?.slice(0, FAILURE_REASON_MAX);
  }
}
