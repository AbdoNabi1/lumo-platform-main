import { createHash } from "node:crypto";
import {
  AggregateRoot,
  BusinessRuleError,
  deterministicEntityId,
  Money,
  UniqueEntityId,
} from "@platform/domain";
import { Charge } from "./charge";
import { PaymentCaptured } from "./events/payment-captured.event";
import { PaymentFailed } from "./events/payment-failed.event";
import { PaymentRefunded } from "./events/payment-refunded.event";
import { PaymentTransitioned } from "./events/payment-transitioned.event";
import { PaymentWebhookReceived } from "./events/payment-webhook-received.event";
import { RefundTransitioned, type RefundState } from "./events/refund-transitioned.event";
import {
  PaymentAttempt,
  type PaymentAttemptKind,
  type PaymentAttemptOutcome,
} from "./payment-attempt";
import { Refund, refundHoldsCapacity } from "./refund";
import {
  REFUND_NOT_SETTLEABLE,
  RefundNotPaidError,
  RefundNotSettleableError,
  RefundUnconfirmedError,
} from "./refund-errors";
import {
  canTransitionPayment,
  PaymentStatus,
  type PaymentStatusValue,
} from "./value-objects/payment-status";
import { PspReference, type PaymentMethod } from "./value-objects/payment-references";
import type { PaymentProviderKey } from "./value-objects/payment-provider-key";
import { PspToken } from "./value-objects/psp-token";
import type { Result } from "@platform/types";

function must<T>(result: Result<T, { message: string }>): T {
  if (!result.ok) {
    throw new BusinessRuleError("Invalid PSP token derived at capture time");
  }
  return result.value;
}

/**
 * Id of the attempt at `position` in an intent's append-only attempt log: an RFC-4122-shaped
 * (version nibble 5, variant 10) UUID made from the first 16 bytes of
 * SHA-256(`${intentId}:attempt:${position}`).
 *
 * `payment_attempts.id` is `@db.Uuid`. The previous id, `${intentId}${position}`, was 37 characters
 * with 13 hex digits in its last group, so Postgres rejected the insert and any save after an
 * authorize, capture, refund or webhook failed. Deterministic rather than random so a re-save of
 * the same in-memory intent produces the same ids and `createMany({ skipDuplicates: true })` stays
 * idempotent; rehydrated attempts keep their persisted ids, and a new one takes the next position.
 *
 * Byte-for-byte the same derivation as `deterministicEntityId` (being added to `@platform/domain`
 * for shipping and fulfillment on `morbeh/local-carriers`), so payments can switch to that shared
 * helper once it lands without changing a single id.
 */
function attemptId(intentId: string, position: number): string {
  const bytes = createHash("sha256")
    .update(`${intentId}:attempt:${position}`)
    .digest()
    .subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

interface PaymentIntentProps {
  readonly orderRef: string;
  /** Changed only by {@link PaymentIntent.reprice}. */
  amount: Money;
  /** The method the shopper selected — fixed at creation; selects the adapter for every later call. */
  readonly provider: PaymentProviderKey;
  /** The provider's id for the charge itself when it differs from `pspReference` (Paymob: the transaction id, learned from the signed callback). */
  providerTransactionRef?: string;
  status: PaymentStatus;
  readonly charges: Charge[];
  readonly refunds: Refund[];
  readonly attempts: PaymentAttempt[];
  pspReference?: PspReference;
  paymentMethod?: PaymentMethod;
  authorizedAmount?: Money;
}

/**
 * Authorises and captures payment for an order (referenced by bare id), then issues refunds.
 * Legacy state machine (kept intact — the saga depends on `payments.payment_intent.captured`):
 * `requires_payment` → `captured` → `refunded`, or `requires_payment` → `failed`. Full Sprint 4.8
 * lifecycle: `created` → `processing` → `authorized` → `capture_requested` → `captured` →
 * `partially_refunded`/`refunded` → `closed`, with `cancelled`/`expired`/retry side paths. One PSP
 * abstracted behind `PaymentProvider` (`@platform/contracts`); raw card data never touches the
 * aggregate (only a {@link PspToken}/{@link PaymentMethod} token).
 */
export class PaymentIntent extends AggregateRoot<PaymentIntentProps> {
  static create(
    id: UniqueEntityId,
    orderRef: string,
    amount: Money,
    provider: PaymentProviderKey,
  ): PaymentIntent {
    return new PaymentIntent(
      {
        orderRef,
        amount,
        provider,
        status: PaymentStatus.requiresPayment(),
        charges: [],
        refunds: [],
        attempts: [],
      },
      id,
    );
  }

  /** Opens an intent on the full Sprint 4.8 lifecycle — starts at `created`, distinct from the legacy `create()`'s `requires_payment`. */
  static createIntent(
    id: UniqueEntityId,
    orderRef: string,
    amount: Money,
    provider: PaymentProviderKey,
  ): PaymentIntent {
    return new PaymentIntent(
      {
        orderRef,
        amount,
        provider,
        status: PaymentStatus.created(),
        charges: [],
        refunds: [],
        attempts: [],
      },
      id,
    );
  }

  /**
   * Rebuilds a persisted intent exactly as stored - no domain events raised, persisted `version`
   * carried for optimistic locking (ADR-0003, G-12).
   */
  static reconstitute(
    id: UniqueEntityId,
    orderRef: string,
    amount: Money,
    status: PaymentStatus,
    charges: readonly Charge[],
    refunds: readonly Refund[],
    version: number,
    extra: {
      readonly provider: PaymentProviderKey;
      readonly providerTransactionRef?: string;
      readonly attempts?: readonly PaymentAttempt[];
      readonly pspReference?: PspReference;
      readonly paymentMethod?: PaymentMethod;
      readonly authorizedAmount?: Money;
    },
  ): PaymentIntent {
    return new PaymentIntent(
      {
        orderRef,
        amount,
        provider: extra.provider,
        providerTransactionRef: extra.providerTransactionRef,
        status,
        charges: [...charges],
        refunds: [...refunds],
        attempts: extra.attempts === undefined ? [] : [...extra.attempts],
        pspReference: extra.pspReference,
        paymentMethod: extra.paymentMethod,
        authorizedAmount: extra.authorizedAmount,
      },
      id,
      version,
    );
  }

  /**
   * The cash to collect changed because the order was edited (wave 3b-4a). Only a cash payment that nothing has
   * happened to; only `PaymentIntentRepricer.saveRepriced` stores it.
   */
  reprice(amount: Money): void {
    const { provider, status, charges, refunds, authorizedAmount } = this.props;
    if (
      provider !== "cod" ||
      status.value !== "created" ||
      charges.length > 0 ||
      refunds.length > 0 ||
      authorizedAmount !== undefined
    ) {
      throw new BusinessRuleError(
        "Only a cash payment that was not collected can change its amount",
      );
    }
    if (amount.currency !== this.props.amount.currency || amount.amountMinor <= 0) {
      throw new BusinessRuleError("A payment's new amount must be above zero, in its currency");
    }
    this.props.amount = amount;
  }

  capture(pspToken: PspToken, eventId: string, occurredAt: Date): void {
    if (!this.props.status.isRequiresPayment) {
      throw new BusinessRuleError(`Cannot capture a payment that is ${this.props.status.value}`);
    }
    this.props.charges.push(
      Charge.create(UniqueEntityId.from(eventId), this.props.amount, pspToken, occurredAt),
    );
    this.props.status = PaymentStatus.captured();
    this.addDomainEvent(
      new PaymentCaptured(
        { eventId, aggregateId: this.id, occurredAt },
        {
          orderRef: this.props.orderRef,
          amountMinor: this.props.amount.amountMinor,
          currency: this.props.amount.currency,
        },
      ),
    );
  }

  fail(reason: string, eventId: string, occurredAt: Date): void {
    if (!this.props.status.isRequiresPayment) {
      throw new BusinessRuleError(`Cannot fail a payment that is ${this.props.status.value}`);
    }
    this.props.status = PaymentStatus.failed();
    this.addDomainEvent(
      new PaymentFailed(
        { eventId, aggregateId: this.id, occurredAt },
        { orderRef: this.props.orderRef, reason },
      ),
    );
  }

  refund(amount: Money, eventId: string, occurredAt: Date): void {
    if (!this.props.status.isCaptured) {
      throw new BusinessRuleError(`Cannot refund a payment that is ${this.props.status.value}`);
    }
    if (amount.isGreaterThan(this.remaining())) {
      throw new BusinessRuleError("Refund exceeds the captured amount");
    }
    this.props.refunds.push(Refund.create(UniqueEntityId.from(eventId), amount, occurredAt));
    if (this.remaining().isZero()) {
      this.props.status = PaymentStatus.refunded();
    }
    this.addDomainEvent(
      new PaymentRefunded(
        { eventId, aggregateId: this.id, occurredAt },
        {
          orderRef: this.props.orderRef,
          amountMinor: amount.amountMinor,
          currency: amount.currency,
        },
      ),
    );
  }

  /** The generic, validated Sprint 4.8 transition — every named method below delegates to this. */
  transition(toStatus: PaymentStatusValue, eventId: string, occurredAt: Date): void {
    const fromStatus = this.props.status.value;
    if (!canTransitionPayment(fromStatus, toStatus)) {
      throw new BusinessRuleError(
        `Cannot transition payment from "${fromStatus}" to "${toStatus}"`,
      );
    }
    this.move(fromStatus, toStatus, eventId, occurredAt);
  }

  private move(
    fromStatus: PaymentStatusValue,
    toStatus: PaymentStatusValue,
    eventId: string,
    occurredAt: Date,
  ): void {
    this.props.status = PaymentStatus.from(toStatus);
    this.addDomainEvent(
      new PaymentTransitioned(
        { eventId, aggregateId: this.id, occurredAt },
        { orderRef: this.props.orderRef, fromStatus, toStatus },
      ),
    );
  }

  markProcessing(eventId: string, occurredAt: Date): void {
    this.transition("processing", eventId, occurredAt);
  }

  authorize(
    pspReference: PspReference,
    paymentMethod: PaymentMethod,
    authorizedAmountMinor: number,
    eventId: string,
    occurredAt: Date,
  ): void {
    this.transition("authorized", eventId, occurredAt);
    this.props.pspReference = pspReference;
    this.props.paymentMethod = paymentMethod;
    const authorizedAmount = Money.create(authorizedAmountMinor, this.props.amount.currency);
    if (!authorizedAmount.ok) {
      throw new BusinessRuleError("Invalid authorized amount");
    }
    this.props.authorizedAmount = authorizedAmount.value;
    this.recordAttempt("authorize", "succeeded", occurredAt);
  }

  requestCapture(eventId: string, occurredAt: Date): void {
    this.transition("capture_requested", eventId, occurredAt);
  }

  /**
   * Records the captured {@link Charge} (reusing the legacy charge/refund bookkeeping `remaining()` depends on) and transitions to `captured`.
   *
   * For a provider that settles at pay time (`settlesAtPayTime`; the caller passes
   * `integrationEventId` for exactly those) it ALSO raises the legacy
   * `PaymentCaptured` event (`payments.payment_intent.captured`) — the only event Orders'
   * `PaymentCapturedConsumer` and Finance's captured consumer subscribe to, and so the only thing
   * that ever drives an order to paid. The lifecycle transition alone raises
   * `payments.intent.captured`, a different wire type nothing subscribes to (see
   * `finance-settlement-backfill.ts`); for Stripe that pre-existing gap is left as it is, but a
   * provider whose ONLY capture signal is this method must not settle silently. `integrationEventId`
   * is the second, distinct event id that needs.
   */
  markCaptured(eventId: string, occurredAt: Date, integrationEventId?: string): void {
    const capturedAmount = this.props.authorizedAmount ?? this.props.amount;
    const tokenValue = this.props.paymentMethod?.token ?? this.props.pspReference?.value ?? eventId;
    const token = must(PspToken.create(tokenValue));
    this.props.charges.push(
      Charge.create(UniqueEntityId.from(eventId), capturedAmount, token, occurredAt),
    );
    this.transition("captured", eventId, occurredAt);
    this.recordAttempt("capture", "succeeded", occurredAt);
    if (integrationEventId !== undefined) {
      this.addDomainEvent(
        new PaymentCaptured(
          { eventId: integrationEventId, aggregateId: this.id, occurredAt },
          {
            orderRef: this.props.orderRef,
            amountMinor: capturedAmount.amountMinor,
            currency: capturedAmount.currency,
          },
        ),
      );
    }
  }

  /**
   * Records the provider's own id for the payment it just created (Paymob: the order id every signed
   * callback carries; Stripe: the `pi_…` id). Set once — a provider id never silently changes.
   */
  recordProviderIntent(providerIntentId: string): void {
    const reference = PspReference.create(providerIntentId);
    if (!reference.ok) {
      throw new BusinessRuleError("Provider returned an empty intent reference");
    }
    if (this.props.pspReference !== undefined) {
      if (this.props.pspReference.value === providerIntentId) return;
      throw new BusinessRuleError("Payment intent already has a different provider reference");
    }
    this.props.pspReference = reference.value;
  }

  /**
   * Walks a direct-capture intent to `capture_requested`, the only status `markCaptured` may follow,
   * for a provider that has no authorize/capture-request phase of its own (one whose declared
   * capabilities say `settlesAtPayTime` — the CALLER checks that; the aggregate holds no
   * capability and knows no provider name). The intermediate `processing`/`authorized` statuses are
   * bookkeeping so the existing transition table is respected, not claims about the money: the
   * caller runs this in the SAME transaction that settles the capture, on the strength of a
   * verified signal (a signature-checked callback, or an operator's confirmed cash collection) —
   * never on order or intent creation. A no-op if already at/after `capture_requested`.
   *
   * `providerTransactionRef` (Paymob's transaction id) is recorded for later refunds.
   */
  prepareDirectCapture(
    nextEventId: () => string,
    occurredAt: Date,
    providerTransactionRef?: string,
  ): void {
    if (providerTransactionRef !== undefined && this.props.providerTransactionRef === undefined) {
      this.props.providerTransactionRef = providerTransactionRef;
    }
    const status = this.props.status.value;
    if (status === "capture_requested" || status === "captured") return;
    if (status === "created") this.transition("processing", nextEventId(), occurredAt);
    if (this.props.status.value === "processing") {
      this.transition("authorized", nextEventId(), occurredAt);
    }
    // Any other starting status (failed, cancelled, expired, refunded, closed…) has no legal path
    // to capture_requested and is rejected by the transition table here.
    this.transition("capture_requested", nextEventId(), occurredAt);
  }

  /**
   * {@link prepareDirectCapture} on the PROVIDER's own verified word that it took the money, which also holds for an
   * intent we `cancelled` or `expired`: that only closed our record, and the customer could still pay on the provider's
   * page (wave 3b-3b). Refusing would leave the money taken and written down nowhere. A method of its own, not an edge in
   * the transition table: no staff action, cash collection or generic status change may revive a cancelled payment.
   */
  prepareProviderCapture(
    nextEventId: () => string,
    occurredAt: Date,
    providerTransactionRef?: string,
  ): void {
    const fromStatus = this.props.status.value;
    if (fromStatus === "cancelled" || fromStatus === "expired") {
      this.move(fromStatus, "capture_requested", nextEventId(), occurredAt);
    }
    this.prepareDirectCapture(nextEventId, occurredAt, providerTransactionRef);
  }

  markFailed(reason: string, eventId: string, occurredAt: Date): void {
    this.transition("failed", eventId, occurredAt);
    this.recordAttempt("capture", "failed", occurredAt, reason);
  }

  cancelAuthorization(eventId: string, occurredAt: Date): void {
    this.transition("cancelled", eventId, occurredAt);
  }

  markExpired(eventId: string, occurredAt: Date): void {
    this.transition("expired", eventId, occurredAt);
  }

  /** Retries a failed intent back into `processing`. */
  retry(eventId: string, occurredAt: Date): void {
    this.transition("processing", eventId, occurredAt);
  }

  close(eventId: string, occurredAt: Date): void {
    this.transition("closed", eventId, occurredAt);
  }

  /**
   * Reserves a refund BEFORE any PSP call: validates the invariant and durably records a
   * `pending` {@link Refund} (via the caller's `save()`) so `remaining()` immediately reflects
   * it. This is the concurrency-safety boundary (Phase A.4): two callers racing this method
   * against the same persisted version can both pass the `remaining()` check only if their reads
   * predate either's commit — but only one's `save()` can win the optimistic-lock (`version`)
   * race, so at most one reservation for a given slice of `remaining()` is ever durably recorded
   * before any PSP call is made. `eventId` doubles as the refund's own id — the caller reuses it
   * to address this exact reservation in `completeRefund`/`failRefund` and as PSP idempotency-key
   * material. Emits `refund.transitioned` (`requested`).
   *
   * Phase A.5 (refund-idempotency remediation): `idempotencyKey`, when supplied, is the STABLE
   * identity of the LOGICAL refund (e.g. Returns' `<returnId>:refund`) — distinct from `eventId`
   * (a fresh id minted per call, used only for a genuinely NEW reservation's domain-event/entity
   * id). A retry of the WHOLE `requestRefund()` call (crash, timeout, at-least-once redelivery)
   * with the SAME `idempotencyKey` finds the EXISTING reservation instead of creating a second one
   * — `isNew: false`, no new domain event, no capacity re-validated/re-consumed — so the PSP
   * idempotency key derived from the reservation id (`RefundPaymentLifecycle`) stays stable across
   * full-request retries too, not only retries of one reservation's settlement step (closes the gap
   * left open by Phase A.4's report, Retry Analysis). Reusing the key with a different amount is
   * rejected (the identity must always describe the same money movement — Task 11 tamper
   * protection). Reusing the key after the prior attempt definitively `failed` is also rejected
   * (`RefundNotPaidError`): a refused attempt must not be silently resurrected under the same
   * identity; a retry needs a new key.
   *
   * A NEW reservation (another key, or none) is refused while a sent refund is unconfirmed (M6,
   * `RefundUnconfirmedError`), and first settles every never-sent reservation older than 60 s as
   * failed (N5) — the only place such a row's amount is freed. Its own key still finds it above.
   *
   * A new reservation is never sent: {@link markSent} claims it right before the provider call.
   */
  requestRefund(
    amount: Money,
    eventId: string,
    occurredAt: Date,
    idempotencyKey?: string,
  ): { readonly refund: Refund; readonly isNew: boolean } {
    if (idempotencyKey !== undefined) {
      const existing = this.props.refunds.find((r) => r.idempotencyKey === idempotencyKey);
      if (existing !== undefined) {
        if (!existing.amount.equals(amount)) {
          throw new BusinessRuleError(
            `Refund idempotency key "${idempotencyKey}" was already used for a different amount`,
          );
        }
        if (existing.status === "failed") {
          throw new RefundNotPaidError(
            `Refund idempotency key "${idempotencyKey}" already failed — a new attempt requires a new key`,
          );
        }
        return { refund: existing, isNew: false };
      }
    }

    // M6 before capacity: a fully reserved payment must say "unconfirmed", not "exceeds".
    if (this.unconfirmedRefund !== undefined) throw new RefundUnconfirmedError();
    this.releaseAbandoned(occurredAt);
    if (amount.isGreaterThan(this.remaining())) {
      throw new BusinessRuleError("Refund exceeds the captured amount");
    }
    const refund = Refund.create(
      UniqueEntityId.from(eventId),
      amount,
      occurredAt,
      "pending",
      idempotencyKey,
    );
    this.props.refunds.push(refund);
    this.addDomainEvent(
      new RefundTransitioned(
        { eventId, aggregateId: this.id, occurredAt },
        {
          orderRef: this.props.orderRef,
          amountMinor: amount.amountMinor,
          currency: amount.currency,
          state: "requested",
          refundId: refund.id.toString(),
          paymentIntentId: this.id.toString(),
          ...(refund.idempotencyKey !== undefined ? { refundKey: refund.idempotencyKey } : {}),
        },
      ),
    );
    return { refund, isNew: true };
  }

  /** N5: never-sent reservations that no longer hold money are settled as failed, so it is free. */
  private releaseAbandoned(now: Date): void {
    for (const refund of this.props.refunds) {
      if (refundHoldsCapacity(refund, now)) continue;
      if (refund.status !== "pending") continue;
      const refundId = refund.id.toString();
      // An event id of its own, the same on a retried attempt: a refund is released at most once.
      const eventId = deterministicEntityId(`${refundId}:released`).toString();
      this.failRefund(refundId, eventId, now, "never sent: abandoned");
    }
  }

  findRefund(refundId: string): Refund | undefined {
    return this.props.refunds.find((r) => r.id.toString() === refundId);
  }

  /** The sent refund whose outcome is not known yet, if any (M6, M10, M14). */
  get unconfirmedRefund(): Refund | undefined {
    return this.props.refunds.find((refund) => refund.isUnconfirmed);
  }

  /**
   * Claim the right to send a reservation (M3); the caller persists it under the version check before
   * calling the provider. `false` = someone already sent it.
   */
  markSent(refundId: string, sentAt: Date): boolean {
    const refund = this.findReservedRefund(refundId);
    if (refund.status !== "pending") {
      throw new BusinessRuleError(`Refund ${refundId} is already ${refund.status}`);
    }
    if (refund.sentAt !== undefined) return false;
    // M6 again: two reservations can both be made before either is sent (N4).
    if (this.unconfirmedRefund !== undefined) throw new RefundUnconfirmedError();
    refund.markSent(sentAt);
    return true;
  }

  /** Staff settle a refund the provider could not confirm (M5). */
  settleByStaff(
    refundId: string,
    outcome: "paid" | "not_paid",
    by: { readonly actorId: string; readonly note: string },
    eventId: string,
    now: Date,
  ): void {
    const refund = this.findReservedRefund(refundId);
    if (!refund.canSettle(now)) {
      throw new RefundNotSettleableError(REFUND_NOT_SETTLEABLE);
    }
    refund.recordStaffSettlement(by.actorId, by.note, now);
    if (outcome === "paid") this.completeRefund(refundId, eventId, now);
    else this.failRefund(refundId, eventId, now, "staff: not paid");
  }

  private findReservedRefund(refundId: string): Refund {
    const refund = this.props.refunds.find((r) => r.id.toString() === refundId);
    if (refund === undefined) {
      throw new BusinessRuleError(`No reserved refund ${refundId} on this payment intent`);
    }
    return refund;
  }

  /** Settles a `pending` reservation after the PSP confirms it — transitions to `partially_refunded`/`refunded`, emits `refund.transitioned` (`completed`). */
  completeRefund(refundId: string, eventId: string, occurredAt: Date): void {
    const refund = this.findReservedRefund(refundId);
    refund.markCompleted();
    this.props.status = this.remaining().isZero()
      ? PaymentStatus.refunded()
      : PaymentStatus.from("partially_refunded");
    this.recordAttempt("refund", "succeeded", occurredAt);
    this.addDomainEvent(
      new RefundTransitioned(
        { eventId, aggregateId: this.id, occurredAt },
        {
          orderRef: this.props.orderRef,
          amountMinor: refund.amount.amountMinor,
          currency: refund.amount.currency,
          state: "completed",
          refundId: refund.id.toString(),
          paymentIntentId: this.id.toString(),
          ...(refund.idempotencyKey !== undefined ? { refundKey: refund.idempotencyKey } : {}),
        },
      ),
    );
  }

  /** Releases a `pending` reservation after the PSP call fails — excludes it from `remaining()`, emits `refund.transitioned` (`failed`). Does not change the intent's own status. */
  failRefund(refundId: string, eventId: string, occurredAt: Date, reason: string): void {
    const refund = this.findReservedRefund(refundId);
    refund.markFailed(reason);
    this.recordAttempt("refund", "failed", occurredAt, reason);
    this.addDomainEvent(
      new RefundTransitioned(
        { eventId, aggregateId: this.id, occurredAt },
        {
          orderRef: this.props.orderRef,
          amountMinor: refund.amount.amountMinor,
          currency: refund.amount.currency,
          state: "failed",
          refundId: refund.id.toString(),
          paymentIntentId: this.id.toString(),
          ...(refund.idempotencyKey !== undefined ? { refundKey: refund.idempotencyKey } : {}),
        },
      ),
    );
  }

  /** Records a PSP webhook receipt (replay-safety is enforced by the application layer's `ProcessedWebhookStore`, before this is ever called twice for the same event). */
  recordWebhook(provider: string, kind: string, eventId: string, occurredAt: Date): void {
    this.recordAttempt("webhook", "succeeded", occurredAt, kind);
    this.addDomainEvent(
      new PaymentWebhookReceived(
        { eventId, aggregateId: this.id, occurredAt },
        { orderRef: this.props.orderRef, provider, kind },
      ),
    );
  }

  /**
   * Captured minus refunded-or-reserved (in the intent's currency). `pending` refunds count here
   * too — that is what makes a reservation (`requestRefund`) durably shrink the refundable
   * capacity for every subsequent reader, before the PSP is ever called (Phase A.4). Only `failed`
   * refunds are excluded (their reservation was released).
   */
  private remaining(): Money {
    const captured = this.props.charges.reduce(
      (acc, charge) => acc.plus(charge.amount),
      Money.zero(this.props.amount.currency),
    );
    return this.props.refunds
      .filter((refund) => refund.status !== "failed")
      .reduce((acc, refund) => acc.minus(refund.amount), captured);
  }

  /** Captured − non-failed refunds (pending reservations count), in minor units. Public twin of the private remaining(). */
  get refundableMinor(): number {
    return this.remaining().amountMinor;
  }

  /** What can still be refunded at `now`, by the shared rule (N5): a stale never-sent row holds nothing. */
  refundableMinorAt(now: Date): number {
    const held = this.props.refunds
      .filter((refund) => refundHoldsCapacity(refund, now))
      .reduce((sum, refund) => sum + refund.amount.amountMinor, 0);
    return this.capturedMinor() - held;
  }

  private capturedMinor(): number {
    return this.props.charges.reduce((sum, charge) => sum + charge.amount.amountMinor, 0);
  }

  private recordAttempt(
    kind: PaymentAttemptKind,
    outcome: PaymentAttemptOutcome,
    occurredAt: Date,
    reference?: string,
  ): void {
    this.props.attempts.push(
      PaymentAttempt.create(
        UniqueEntityId.from(attemptId(this.id.toString(), this.props.attempts.length)),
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

  get amount(): Money {
    return this.props.amount;
  }

  get status(): PaymentStatus {
    return this.props.status;
  }

  /** Captures against this intent (persisted verbatim). */
  get charges(): readonly Charge[] {
    return this.props.charges;
  }

  /** Refunds issued against this intent (persisted verbatim). */
  get refunds(): readonly Refund[] {
    return this.props.refunds;
  }

  /** The append-only lifecycle-attempt log (persisted verbatim). */
  get attempts(): readonly PaymentAttempt[] {
    return this.props.attempts;
  }

  get provider(): PaymentProviderKey {
    return this.props.provider;
  }

  get providerTransactionRef(): string | undefined {
    return this.props.providerTransactionRef;
  }

  get pspReference(): PspReference | undefined {
    return this.props.pspReference;
  }

  get paymentMethod(): PaymentMethod | undefined {
    return this.props.paymentMethod;
  }

  get authorizedAmount(): Money | undefined {
    return this.props.authorizedAmount;
  }
}

export type { RefundState };
