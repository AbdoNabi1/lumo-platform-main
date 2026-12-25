import type { UseCase } from "@platform/application";
import {
  isRefundOutcomeReader,
  RefundRefusedError,
  type Clock,
  type IdGenerator,
  type RefundOutcome,
} from "@platform/contracts";
import { BusinessRuleError, Guard, isDomainError, Money, UniqueEntityId } from "@platform/domain";
import type { TransactionalUnitOfWork } from "@platform/repository";
import { err, ok, type Result } from "@platform/types";
import {
  ConcurrencyError,
  type DomainError,
  logger,
  NotFoundError,
  ValidationError,
} from "@platform/utils";
import { PaymentIntent } from "../domain/payment-intent";
import type { PaymentIntentRepository } from "../domain/payment-intent-repository";
import type { Refund, RefundStatus } from "../domain/refund";
import {
  REFUND_NOT_SETTLEABLE,
  RefundNotPaidError,
  RefundNotSettleableError,
  RefundUnconfirmedError,
} from "../domain/refund-errors";
import { PaymentMethod, PspReference } from "../domain/value-objects/payment-references";
import type { PaymentStatusValue } from "../domain/value-objects/payment-status";
import {
  isWellFormedProviderKey,
  type PaymentProviderKey,
} from "../domain/value-objects/payment-provider-key";
import { isSettledByOperatorConfirmation } from "../domain/value-objects/provider-capabilities";
import {
  capabilitiesOrRefusal,
  PaymentProviderUnavailableError,
  type FinancePort,
  type NotificationPort,
  type PaymentNotificationEvent,
  type OrdersPort,
  type PaymentProvider,
  type PaymentProviderResolver,
} from "./ports";

export interface PaymentIntentStatusOutput {
  readonly paymentIntentId: string;
  readonly status: string;
}

export interface CreatePaymentIntentLifecycleInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly orderRef: string;
  readonly amountMinor: number;
  readonly currency: string;
  /**
   * WP-13 decision 3: the payment method the SHOPPER selected. Required and never inferred — this
   * use case has no default and no preference between providers. Validated against the closed set
   * of methods, then against what the merchant has enabled.
   */
  readonly provider: string;
  /**
   * Deny by default (order operations Part 4, Ruling 8): a `recordedByStaff` provider (`manual`) is
   * refused as an unknown method unless the caller says `true`. Only Checkout's payment initiation
   * sets it, and only for a draft order's session — a fact it reads from the session, never from a
   * request. The admin `POST /payment-intents` route can never set it.
   */
  readonly allowStaffRecorded?: boolean;
}

export interface CreatePaymentIntentLifecycleOutput extends PaymentIntentStatusOutput {
  readonly provider: string;
  readonly providerIntentId: string;
  readonly clientHandle?: string;
}

export interface PaymentLifecycleDeps {
  readonly intents: PaymentIntentRepository;
  readonly unitOfWork: TransactionalUnitOfWork<unknown>;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /**
   * Resolves the provider per request from the tenant and the intent's selected method (ADR-0014).
   * Replaces the construction-time `paymentProvider` singleton: a provider may hold ONE merchant's
   * credentials, so it can no longer be captured once and shared.
   */
  readonly providers: PaymentProviderResolver;
  readonly ordersPort?: OrdersPort;
  readonly financePort?: FinancePort;
  readonly notifications?: NotificationPort;
}

/**
 * Bounded retry on optimistic-lock conflicts only (Phase A.4). `PrismaPaymentIntentRepository.save`
 * throws `ConcurrencyError` when a concurrent writer already advanced the row's `version` — that is
 * expected/recoverable under real concurrency (two replicas racing the same intent), so the whole
 * read-validate-write attempt (fresh `findById`, fresh `remaining()` check) is retried from scratch
 * against the now-current row. Any other error (including a Result-channel domain rejection, which
 * is returned not thrown) propagates immediately — this never masks a genuine business rejection.
 */
export async function withConcurrencyRetry<T>(
  maxAttempts: number,
  attempt: () => Promise<T>,
): Promise<T> {
  for (let i = 1; i <= maxAttempts; i += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof ConcurrencyError) || i === maxAttempts) {
        throw error;
      }
    }
  }
  throw new Error("unreachable");
}

export async function notifyBestEffort(
  deps: PaymentLifecycleDeps,
  intent: PaymentIntent,
  tenantId: string,
  event?: PaymentNotificationEvent,
): Promise<void> {
  try {
    await deps.ordersPort?.reportPaymentOutcome(intent.orderRef, intent.status.value, tenantId);
    await deps.notifications?.notify(intent.orderRef, intent.status.value, tenantId, event);
  } catch {
    // Best-effort: a reference-only notification failure never fails the intent's own transition.
  }
}

/**
 * Creates the domain intent and the PSP-side intent (`PaymentProvider.createIntent`).
 *
 * Phase A.13 (Task 5, long-transaction remediation): split into a reserve/PSP-call/settle-on-
 * failure shape, reusing the pattern already proven for capture (A.8) and refund (A.4) — the PSP
 * call used to happen INSIDE the same `unitOfWork.run` transaction that persisted the domain row,
 * holding a PostgreSQL connection/transaction open for the full duration of a real network call
 * (the long-transaction anti-pattern A.7 flagged, never fixed here at the time). Unlike
 * capture/refund, `create` has no caller-supplied id to race on — each call mints a fresh
 * `UniqueEntityId`, so there is no existing-row concurrency to protect against; the reservation
 * exists purely to move the PSP call outside the transaction, not to defend against racing writers.
 *   1. `reserve` — persists the intent at its initial `created` status in its own committed
 *      transaction, BEFORE the PSP is ever called.
 *   2. The PSP call itself, deliberately outside any open transaction.
 *   3. On PSP failure: `settleFailure` moves the now-dangling `created` reservation to its
 *      terminal `cancelled` state (`created -> cancelled` is a legal transition — `payment-
 *      status.ts`; `created` has no direct `-> failed` transition) rather than leaving an
 *      ambiguous row with no PSP counterpart, then the original PSP error is rethrown unchanged
 *      (unrecognized/unhandled — same as before this refactor, and the same shape
 *      `RefundPaymentLifecycle.execute` already uses for its own PSP-failure path).
 * On success nothing further is persisted — `providerIntentId`/`clientHandle` are returned to the
 * caller but were never part of the domain row (no column stores them), so behavior there is
 * unchanged from before this refactor.
 */
export class CreatePaymentIntentLifecycle implements UseCase<
  CreatePaymentIntentLifecycleInput,
  CreatePaymentIntentLifecycleOutput,
  DomainError
> {
  private readonly deps: PaymentLifecycleDeps;
  private static readonly MAX_CONCURRENCY_RETRIES = 5;

  constructor(deps: PaymentLifecycleDeps) {
    this.deps = deps;
  }

  async execute(
    input: CreatePaymentIntentLifecycleInput,
  ): Promise<Result<CreatePaymentIntentLifecycleOutput, DomainError>> {
    const orderRef = Guard.againstEmpty(input.orderRef, "orderRef");
    if (!orderRef.ok) return err(orderRef.error);
    const amount = Money.create(input.amountMinor, input.currency);
    if (!amount.ok) return err(amount.error);

    if (!isWellFormedProviderKey(input.provider)) {
      return err(new ValidationError("Unknown payment method", []));
    }
    const providerKey = input.provider;

    if (
      input.allowStaffRecorded !== true &&
      this.deps.providers.capabilitiesOf(providerKey)?.recordedByStaff === true
    ) {
      return err(new ValidationError("Unknown payment method", []));
    }

    // Resolve BEFORE reserving: a method the merchant has not enabled (or that nothing real backs)
    // must be refused without leaving a dangling intent behind.
    let paymentProvider: PaymentProvider;
    try {
      paymentProvider = await this.deps.providers.resolveForNewPayment(input.tenantId, providerKey);
    } catch (error) {
      if (error instanceof PaymentProviderUnavailableError) {
        return err(new ValidationError(error.message, []));
      }
      throw error;
    }

    const id = UniqueEntityId.from(this.deps.idGenerator.generate());
    const intent = await this.reserve(
      id,
      input.orderRef,
      amount.value,
      providerKey,
      input.tenantId,
    );

    let providerIntent;
    try {
      providerIntent = await paymentProvider.createIntent({
        tenantId: input.tenantId,
        orderRef: input.orderRef,
        amountMinor: input.amountMinor,
        currency: input.currency,
        idempotencyKey: `${id.toString()}:create`,
      });
    } catch (error) {
      await this.settleFailure(id, input.tenantId);
      throw error;
    }

    // Persist the provider's own reference. Paymob's signed callback identifies the payment ONLY by
    // this order id, and a webhook is correlated to its intent through it (`findByPspReference`).
    await this.recordProviderIntent(id, input.tenantId, providerIntent.providerIntentId);

    return ok({
      paymentIntentId: id.toString(),
      status: intent.status.value,
      provider: providerKey,
      providerIntentId: providerIntent.providerIntentId,
      clientHandle: providerIntent.clientHandle,
    });
  }

  private async reserve(
    id: UniqueEntityId,
    orderRef: string,
    amount: Money,
    provider: PaymentProviderKey,
    tenantId: string,
  ): Promise<PaymentIntent> {
    const intent = PaymentIntent.createIntent(id, orderRef, amount, provider);
    await this.deps.unitOfWork.run(async (tx) => {
      await this.deps.intents.save(intent, tenantId, tx);
    });
    return intent;
  }

  private async recordProviderIntent(
    id: UniqueEntityId,
    tenantId: string,
    providerIntentId: string,
  ): Promise<void> {
    await withConcurrencyRetry(CreatePaymentIntentLifecycle.MAX_CONCURRENCY_RETRIES, () =>
      this.deps.unitOfWork.run(async (tx) => {
        const current = await this.deps.intents.findById(id.toString(), tenantId, tx);
        if (current === null) return;
        current.recordProviderIntent(providerIntentId);
        await this.deps.intents.save(current, tenantId, tx);
      }),
    );
  }

  private async settleFailure(id: UniqueEntityId, tenantId: string): Promise<void> {
    await this.deps.unitOfWork.run(async (tx) => {
      const current = await this.deps.intents.findById(id.toString(), tenantId, tx);
      if (current !== null && current.status.value === "created") {
        current.transition("cancelled", this.deps.idGenerator.generate(), this.deps.clock.now());
        await this.deps.intents.save(current, tenantId, tx);
      }
    });
  }
}

export interface PaymentIntentIdInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly paymentIntentId: string;
}

export interface AdvancePaymentInput extends PaymentIntentIdInput {
  readonly toStatus: PaymentStatusValue;
}

/** Generic validated transition — moves a payment intent to any status its current status's transition table allows. */
export class AdvancePayment implements UseCase<
  AdvancePaymentInput,
  PaymentIntentStatusOutput,
  DomainError
> {
  private readonly deps: PaymentLifecycleDeps;

  constructor(deps: PaymentLifecycleDeps) {
    this.deps = deps;
  }

  async execute(
    input: AdvancePaymentInput,
  ): Promise<Result<PaymentIntentStatusOutput, DomainError>> {
    return this.deps.unitOfWork.run<Result<PaymentIntentStatusOutput, DomainError>>(async (tx) => {
      const intent = await this.deps.intents.findById(input.paymentIntentId, input.tenantId, tx);
      if (intent === null) {
        return err(new NotFoundError("Payment intent not found"));
      }

      try {
        intent.transition(input.toStatus, this.deps.idGenerator.generate(), this.deps.clock.now());
      } catch (error) {
        if (isDomainError(error)) return err(error);
        throw error;
      }

      await this.deps.intents.save(intent, input.tenantId, tx);
      await notifyBestEffort(this.deps, intent, input.tenantId);
      return ok({ paymentIntentId: intent.id.toString(), status: intent.status.value });
    });
  }
}

export interface AuthorizePaymentInput extends PaymentIntentIdInput {
  readonly pspReference: string;
  readonly paymentMethodToken: string;
  readonly paymentMethodBrand?: string;
  readonly authorizedAmountMinor: number;
}

/** Records the PSP's authorization (reference + tokenized method), transitioning to `authorized`. */
export class AuthorizePayment implements UseCase<
  AuthorizePaymentInput,
  PaymentIntentStatusOutput,
  DomainError
> {
  private readonly deps: PaymentLifecycleDeps;

  constructor(deps: PaymentLifecycleDeps) {
    this.deps = deps;
  }

  async execute(
    input: AuthorizePaymentInput,
  ): Promise<Result<PaymentIntentStatusOutput, DomainError>> {
    const pspReference = PspReference.create(input.pspReference);
    if (!pspReference.ok) return err(pspReference.error);
    const paymentMethod = PaymentMethod.create(input.paymentMethodToken, input.paymentMethodBrand);
    if (!paymentMethod.ok) return err(paymentMethod.error);

    return this.deps.unitOfWork.run<Result<PaymentIntentStatusOutput, DomainError>>(async (tx) => {
      const intent = await this.deps.intents.findById(input.paymentIntentId, input.tenantId, tx);
      if (intent === null) {
        return err(new NotFoundError("Payment intent not found"));
      }

      // Phase A.11 (Task 1/14): unlike capture/refund, `authorize` had no idempotency protection of
      // its own — it relies entirely on the HTTP-transport `idempotent: true` response-replay cache
      // (`packages/http/src/server.ts`), which does nothing at all when the caller omits the
      // `Idempotency-Key` header. A retry that reaches here a second time for an intent already
      // `authorized` used to fall straight into `intent.authorize()` -> `transition("authorized", ...)`,
      // which throws: `TRANSITIONS` (`payment-status.ts`) has no `authorized -> authorized`
      // self-transition (by design — a self-loop is not a "move"), the same shape as the
      // `RecordWebhook` gap this phase already closed. A retry presenting the IDENTICAL PSP
      // reference/amount is the SAME logical authorization and is a safe no-op; one presenting a
      // DIFFERENT reference or amount is a genuine conflict (a different authorization entirely) and
      // must still be rejected, not silently accepted.
      if (intent.status.value === "authorized") {
        const samePsp = intent.pspReference?.value === pspReference.value.value;
        const sameAmount = intent.authorizedAmount?.amountMinor === input.authorizedAmountMinor;
        if (samePsp && sameAmount) {
          return ok({ paymentIntentId: intent.id.toString(), status: intent.status.value });
        }
        return err(
          new BusinessRuleError("Payment intent is already authorized with different details"),
        );
      }

      try {
        intent.authorize(
          pspReference.value,
          paymentMethod.value,
          input.authorizedAmountMinor,
          this.deps.idGenerator.generate(),
          this.deps.clock.now(),
        );
      } catch (error) {
        if (isDomainError(error)) return err(error);
        throw error;
      }

      await this.deps.intents.save(intent, input.tenantId, tx);
      return ok({ paymentIntentId: intent.id.toString(), status: intent.status.value });
    });
  }
}

interface CaptureReservation {
  readonly provider: PaymentProviderKey;
  readonly pspReference: string;
  /** The intent was already `captured` by a prior attempt — the caller must skip the PSP call and `settle()` entirely. */
  readonly alreadyCaptured: boolean;
  readonly status: string;
}

/**
 * Requests capture from the PSP (`PaymentProvider.capture`), then transitions to `captured` —
 * Payments never captures locally.
 *
 * Phase A.8 (capture-concurrency remediation): split into a `reserve`/PSP-call/`settle` shape,
 * reusing the pattern already proven for `RefundPaymentLifecycle` (Phase A.4) — but adapted, not
 * copied: capture has no partial-amount/"remaining capacity" concept (a payment intent is captured
 * once, in full), so unlike refund there is no per-slice reservation amount to validate, only a
 * single durable state transition to commit before the PSP is ever called:
 *   1. `reserve` — durably transitions the intent to `capture_requested` (`PaymentIntent.
 *      requestCapture`) BEFORE any PSP call, in its own committed transaction. Two racing callers
 *      can only make ONE such commit win (`PrismaPaymentIntentRepository.save`'s `version` check);
 *      the loser retries (`withConcurrencyRetry`) against the now-current row and finds it already
 *      `capture_requested` — a RESUME, not a failure (see below).
 *   2. The PSP call itself, deliberately OUTSIDE any open transaction — the prior implementation
 *      called the PSP from inside the same transaction that read+validated+would eventually persist
 *      the capture, holding a DB connection/lock for the full duration of a real network call (the
 *      long-transaction anti-pattern A.7 flagged). The PSP idempotency key (`<intentId>:capture`)
 *      is, and was already, fully deterministic — derived only from the intent id, never a
 *      per-attempt random id — so unlike the pre-A.5 refund bug, this call was never at risk of
 *      presenting the PSP two DIFFERENT identities for one logical capture; this phase's exploit
 *      tests confirm the PSP itself only ever moves money once. What this split actually fixes is:
 *      (a) the transaction is no longer held open for the PSP round-trip, and (b) a crash between a
 *      successful PSP call and this step's commit now leaves the intent at the durable, PSP-webhook-
 *      reconcilable `capture_requested` status (`capture_requested -> captured` IS a legal
 *      transition) instead of silently reverting to `authorized` (`authorized -> captured` is NOT a
 *      legal transition — a webhook arriving after that kind of crash could never repair the state).
 *   3. `settle` — marks the SAME reservation `captured` (idempotent: if a racing settle already got
 *      there first, this is a no-op read, not a second write) and runs the existing best-effort
 *      notify/Finance side effects.
 * A `reserve()` call that finds the intent already `capture_requested` (a RESUME — the previous
 * attempt's reservation committed but its `settle()` never ran, whether from a losing concurrency
 * race, a crash, or a caller retry) does not re-run `requestCapture` (illegal: `capture_requested`
 * has no self-transition) — it re-presents the SAME deterministic PSP identity and proceeds straight
 * to the PSP call again, which is safe for exactly the reason above. This also means a PSP capture
 * failure leaves the intent at `capture_requested`, not reverted to `authorized` — deliberately: a
 * fresh `reserve()` on retry finds it and resumes immediately, so a failure never permanently blocks
 * a legitimate subsequent capture (Task 18), without inventing a new `failed`-capture state this
 * codebase's transition table does not already model a retry path for (`PaymentIntent.markFailed`
 * exists but was, and remains, unused by any use case — reusing it here would additionally require a
 * full `processing`→`authorized` re-authorization before another capture could ever be attempted,
 * a behavior change with no evidence it is wanted, so this fix does not introduce it).
 */
export class CapturePaymentLifecycle implements UseCase<
  PaymentIntentIdInput,
  PaymentIntentStatusOutput,
  DomainError
> {
  private readonly deps: PaymentLifecycleDeps;
  private static readonly MAX_CONCURRENCY_RETRIES = 5;

  constructor(deps: PaymentLifecycleDeps) {
    this.deps = deps;
  }

  async execute(
    input: PaymentIntentIdInput,
  ): Promise<Result<PaymentIntentStatusOutput, DomainError>> {
    const reservation = await this.reserve(input.paymentIntentId, input.tenantId);
    if (!reservation.ok) return err(reservation.error);
    const { pspReference, alreadyCaptured, status, provider } = reservation.value;

    if (alreadyCaptured) {
      return ok({ paymentIntentId: input.paymentIntentId, status });
    }

    const paymentProvider = await this.deps.providers.resolveForExisting(input.tenantId, provider);
    await paymentProvider.capture(pspReference, `${input.paymentIntentId}:capture`);

    return this.settle(input.paymentIntentId, input.tenantId);
  }

  private async reserve(
    paymentIntentId: string,
    tenantId: string,
  ): Promise<Result<CaptureReservation, DomainError>> {
    return withConcurrencyRetry(CapturePaymentLifecycle.MAX_CONCURRENCY_RETRIES, () =>
      this.deps.unitOfWork.run<Result<CaptureReservation, DomainError>>(async (tx) => {
        const intent = await this.deps.intents.findById(paymentIntentId, tenantId, tx);
        if (intent === null) {
          return err(new NotFoundError("Payment intent not found"));
        }
        const capabilities = capabilitiesOrRefusal(this.deps.providers, intent.provider);
        if (!capabilities.ok) return err(capabilities.error);
        // A provider that settles at pay time has no "request capture" step to make. Refusing here —
        // before any transition and before any provider call — is what stops a generic capture
        // request from settling a cash-on-delivery order nobody has paid for.
        if (capabilities.value.settlesAtPayTime && intent.status.value !== "captured") {
          return err(
            new BusinessRuleError(
              isSettledByOperatorConfirmation(capabilities.value)
                ? "This payment is settled by an operator confirming the collection, not by a capture request"
                : `A ${intent.provider} payment is captured when the customer pays; there is no capture request to make`,
            ),
          );
        }
        if (intent.pspReference === undefined) {
          return err(new ValidationError("Cannot capture before authorization", []));
        }

        if (intent.status.value === "captured") {
          return ok({
            provider: intent.provider,
            pspReference: intent.pspReference.value,
            alreadyCaptured: true,
            status: intent.status.value,
          });
        }
        if (intent.status.value === "capture_requested") {
          // Resume: a prior attempt already durably reserved this capture (losing concurrency
          // race, crash, or caller retry) — no new transition, no new write.
          return ok({
            provider: intent.provider,
            pspReference: intent.pspReference.value,
            alreadyCaptured: false,
            status: intent.status.value,
          });
        }

        try {
          intent.requestCapture(this.deps.idGenerator.generate(), this.deps.clock.now());
        } catch (error) {
          if (isDomainError(error)) return err(error);
          throw error;
        }

        await this.deps.intents.save(intent, tenantId, tx);
        return ok({
          provider: intent.provider,
          pspReference: intent.pspReference.value,
          alreadyCaptured: false,
          status: intent.status.value,
        });
      }),
    );
  }

  /**
   * Phase A.9: made accessible (was `private`) so `RecordWebhook` can settle a `captured` PSP
   * webhook event through this EXACT code — Charge creation, best-effort Orders/Notifications,
   * Finance recording, and idempotent-resume safety — rather than duplicating this logic in the
   * webhook use case (see `record-webhook.use-case.ts`'s `CaptureSettlementPort`).
   */
  async settle(
    paymentIntentId: string,
    tenantId: string,
  ): Promise<Result<PaymentIntentStatusOutput, DomainError>> {
    // M11: what to tell is returned by the attempt that committed, never kept outside it.
    interface Settled {
      readonly result: Result<PaymentIntentStatusOutput, DomainError>;
      readonly notify?: PaymentIntent;
    }
    const settled = await withConcurrencyRetry(
      CapturePaymentLifecycle.MAX_CONCURRENCY_RETRIES,
      () =>
        this.deps.unitOfWork.run<Settled>(async (tx) => {
          const intent = await this.deps.intents.findById(paymentIntentId, tenantId, tx);
          if (intent === null) {
            return { result: err(new NotFoundError("Payment intent not found")) };
          }

          // Phase A.9: `alreadyCaptured` gates BOTH the write and the notify/Finance side effects
          // below — a `settle()` call that finds the intent already `captured` (a losing concurrency
          // retry resuming after the winner committed, a duplicate webhook/retry race, or a plain
          // idempotent replay) must be a pure no-op, not just skip the redundant write while still
          // re-notifying Orders/Notifications and re-posting a Finance ledger entry for money that
          // already settled. Pre-A.9 this guarded only the write, not the side effects below it.
          const alreadyCaptured = intent.status.value === "captured";
          if (!alreadyCaptured) {
            const capabilities = capabilitiesOrRefusal(this.deps.providers, intent.provider);
            if (!capabilities.ok) return { result: err(capabilities.error) };
            try {
              intent.markCaptured(
                this.deps.idGenerator.generate(),
                this.deps.clock.now(),
                capabilities.value.settlesAtPayTime ? this.deps.idGenerator.generate() : undefined,
              );
            } catch (error) {
              if (isDomainError(error)) return { result: err(error) };
              throw error;
            }
            await this.deps.intents.save(intent, tenantId, tx);

            try {
              await this.deps.financePort?.recordPaymentEvent(
                intent.orderRef,
                intent.amount.amountMinor,
                intent.amount.currency,
                "captured",
                tenantId,
              );
            } catch {
              // Best-effort: Finance recording never fails the capture's own result.
            }
          }
          return {
            result: ok({ paymentIntentId: intent.id.toString(), status: intent.status.value }),
            notify: alreadyCaptured ? undefined : intent,
          };
        }),
    );
    if (settled.notify !== undefined) {
      await notifyBestEffort(this.deps, settled.notify, tenantId);
    }
    return settled.result;
  }
}

export interface RefundPaymentLifecycleInput extends PaymentIntentIdInput {
  readonly amountMinor: number;
  readonly currency: string;
  /**
   * Stable identity of the LOGICAL refund (Phase A.5, refund-idempotency remediation) — e.g.
   * Returns' `<returnId>:refund`. Optional: omitting it preserves pre-A.5 behavior (a fresh
   * reservation, and thus a fresh PSP idempotency key, on every call). When supplied, a retry of
   * this WHOLE call with the SAME key is safe — see {@link PaymentIntent.requestRefund}.
   */
  readonly idempotencyKey?: string;
}

export interface RefundPaymentLifecycleOutput extends PaymentIntentStatusOutput {
  /** The Refund entity id this call reserved / resumed / settled — identical on a replay with the same idempotency key. */
  readonly refundId: string;
  /** `unconfirmed`: sent, and nobody knows yet whether the money moved. It is NOT success (N9). */
  readonly state: "completed" | "unconfirmed";
  readonly amountMinor: number;
  readonly currency: string;
}

export interface CheckRefundInput {
  readonly tenantId: string;
  readonly paymentIntentId: string;
  readonly refundId: string;
}

export interface SettleRefundInput extends CheckRefundInput {
  readonly outcome: "paid" | "not_paid";
  /** Why they are sure; trimmed, 1..500 characters. */
  readonly note: string;
  /** The signed-in principal, from the route — never from the request body. */
  readonly actorId: string;
}

export interface SettleRefundOutput extends PaymentIntentStatusOutput {
  readonly refundId: string;
  readonly state: "completed" | "refused" | "unconfirmed";
  /** `none`: still unconfirmed, or a refund that was never sent. */
  readonly settledBy: "provider" | "staff" | "none";
}

/** A sender that stalled this long after its claim no longer sends (N6). */
const REFUND_SEND_WITHIN_MS = 60 * 1000;
const SETTLEMENT_NOTE_MAX = 500;

/** One refund as one transaction saw it: all the next step may use. */
interface RefundSnapshot {
  readonly paymentIntentId: string;
  readonly intentStatus: string;
  readonly provider: PaymentProviderKey;
  /** What the provider addresses a refund by: its charge/transaction id when it has one, else the intent reference. */
  readonly providerRef?: string;
  readonly refundId: string;
  readonly refundStatus: RefundStatus;
  readonly amountMinor: number;
  readonly currency: string;
  readonly sentAt?: Date;
  readonly settledBy?: string;
  readonly canSettle: boolean;
}

/** A definite answer from the provider (or from the record itself, when nobody has to be asked). */
type ProviderVerdict =
  { readonly outcome: "completed" } | { readonly outcome: "refused"; readonly reason: string };

/** A settling transaction's answer, and the refund to tell about once it is committed (M11). */
interface Settled<T> {
  readonly result: Result<T, DomainError>;
  readonly completed?: { readonly intent: PaymentIntent; readonly refund: Refund };
}

type Claim =
  | { readonly claimed: RefundSnapshot; readonly sentAt: Date }
  | { readonly answered: Result<RefundPaymentLifecycleOutput, DomainError> };

function refundOutput(
  row: RefundSnapshot,
  state: RefundPaymentLifecycleOutput["state"],
): RefundPaymentLifecycleOutput {
  return {
    paymentIntentId: row.paymentIntentId,
    status: row.intentStatus,
    refundId: row.refundId,
    state,
    amountMinor: row.amountMinor,
    currency: row.currency,
  };
}

/** A settled row as `execute()` answers it: completed, or the 409 that says nothing was paid. */
function refundAnswer(row: RefundSnapshot): Result<RefundPaymentLifecycleOutput, DomainError> {
  return row.refundStatus === "completed"
    ? ok(refundOutput(row, "completed"))
    : err(new RefundNotPaidError());
}

function settlementOutput(row: RefundSnapshot): SettleRefundOutput {
  const settledBy =
    row.settledBy !== undefined ? "staff" : row.sentAt !== undefined ? "provider" : "none";
  return {
    paymentIntentId: row.paymentIntentId,
    status: row.intentStatus,
    refundId: row.refundId,
    ...(row.refundStatus === "pending"
      ? { state: "unconfirmed", settledBy: "none" }
      : { state: row.refundStatus === "completed" ? "completed" : "refused", settledBy }),
  };
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : "UNKNOWN");

/**
 * Returns money through the provider (`PaymentProvider.refund`) so that it is never sent twice and
 * never recorded as failed without proof.
 *
 * Steps, each database step its own committed transaction and no provider call inside one:
 *   1. `reserve` — records a `pending` {@link Refund}, never sent (`PaymentIntent.requestRefund`). Two
 *      racing callers are serialised by the `version` check (Phase A.4); the same `idempotencyKey`
 *      finds the existing row (Phase A.5).
 *   2. Resolve the provider. If that fails nothing was sent, so the row is failed (REFUND_REFUSED).
 *   3. `claim` — stamps `sent_at` under the version check. Only the caller that stamped it calls the
 *      provider; anyone else is answered "unconfirmed".
 *   4. The call. Resolved = completed. `RefundRefusedError` = proven not paid, the row is failed.
 *      ANY other error = unconfirmed: nothing is written, the row stays `pending` and keeps its amount.
 *   5. `applyVerdict` — settles the row, unless someone else already did.
 *
 * A row that was sent is never sent again. A repeat of its key asks the provider what became of it
 * (`RefundOutcomeReader`); failing that, staff settle it ({@link settleByStaff}).
 *
 * For a provider settled by an operator confirming the money (cash on delivery, G-127), and for an
 * intent without a provider reference, there is nobody to ask: the refund is recorded as completed.
 */
export class RefundPaymentLifecycle implements UseCase<
  RefundPaymentLifecycleInput,
  RefundPaymentLifecycleOutput,
  DomainError
> {
  private readonly deps: PaymentLifecycleDeps;
  private static readonly MAX_CONCURRENCY_RETRIES = 5;

  constructor(deps: PaymentLifecycleDeps) {
    this.deps = deps;
  }

  async execute(
    input: RefundPaymentLifecycleInput,
  ): Promise<Result<RefundPaymentLifecycleOutput, DomainError>> {
    const amount = Money.create(input.amountMinor, input.currency);
    if (!amount.ok) return err(amount.error);

    const reservation = await this.reserve(
      input.paymentIntentId,
      input.tenantId,
      amount.value,
      input.idempotencyKey,
    );
    if (!reservation.ok) return err(reservation.error);
    const row = reservation.value;

    if (row.refundStatus === "completed") return ok(refundOutput(row, "completed"));

    // Decided by the provider's DECLARED capabilities (settles at pay time and cannot call back),
    // never its name; an unregistered provider has none and fails closed at the resolver below.
    // Before `sentAt`: a cash row that predates the column counts as sent and nobody can be asked.
    const capabilities = this.deps.providers.capabilitiesOf(row.provider);
    const recordedOutsidePlatform =
      capabilities !== undefined && isSettledByOperatorConfirmation(capabilities);
    if (row.providerRef === undefined || recordedOutsidePlatform) {
      return this.settle(input.tenantId, row, { outcome: "completed" });
    }

    if (row.sentAt !== undefined) {
      // A resume of a sent refund: ask, never send.
      const verdict = await this.readVerdict(input.tenantId, row);
      return verdict === undefined
        ? ok(refundOutput(row, "unconfirmed"))
        : this.settle(input.tenantId, row, verdict);
    }
    return this.send(input.tenantId, row, row.providerRef);
  }

  /** Staff settle a refund nobody could confirm (M5). A definite provider answer wins over them. */
  async settleByStaff(input: SettleRefundInput): Promise<Result<SettleRefundOutput, DomainError>> {
    const note = input.note.trim();
    if (note.length === 0 || note.length > SETTLEMENT_NOTE_MAX) {
      return err(new ValidationError("A settlement note of 1 to 500 characters is required"));
    }
    if (input.actorId.trim().length === 0) {
      return err(new ValidationError("A settlement needs the person who decided it"));
    }
    const found = await this.read(input);
    if (!found.ok) return err(found.error);
    if (!found.value.canSettle) return err(new RefundNotSettleableError(REFUND_NOT_SETTLEABLE));

    const verdict = await this.readVerdict(input.tenantId, found.value);
    if (verdict !== undefined) {
      // No `settled_by` or note: those mean "a person decided".
      const applied = await this.applyVerdict(input.tenantId, found.value, verdict);
      return applied.ok ? ok(settlementOutput(applied.value)) : err(applied.error);
    }
    return this.decide(input, note);
  }

  /** "Check again" (N13): asks the provider and settles on a definite answer. Never sends. */
  async check(input: CheckRefundInput): Promise<Result<SettleRefundOutput, DomainError>> {
    const found = await this.read(input);
    if (!found.ok) return err(found.error);
    const row = found.value;
    if (row.refundStatus !== "pending") return ok(settlementOutput(row));

    const verdict = await this.readVerdict(input.tenantId, row);
    if (verdict === undefined) return ok(settlementOutput(row));
    const applied = await this.applyVerdict(input.tenantId, row, verdict);
    return applied.ok ? ok(settlementOutput(applied.value)) : err(applied.error);
  }

  private async send(
    tenantId: string,
    row: RefundSnapshot,
    providerRef: string,
  ): Promise<Result<RefundPaymentLifecycleOutput, DomainError>> {
    const ids = { tenantId, paymentIntentId: row.paymentIntentId, refundId: row.refundId };
    let provider: PaymentProvider;
    try {
      provider = await this.deps.providers.resolveForExisting(tenantId, row.provider);
    } catch (error) {
      logger.warn("refund not sent: provider unavailable", { ...ids, error: errorName(error) });
      return this.releaseUnsent(tenantId, row);
    }

    const claim = await this.claim(tenantId, row);
    if ("answered" in claim) return claim.answered;
    const { claimed, sentAt } = claim;
    if (this.deps.clock.now().getTime() - sentAt.getTime() > REFUND_SEND_WITHIN_MS) {
      logger.warn("refund not sent: claimed too long ago", ids);
      return ok(refundOutput(claimed, "unconfirmed"));
    }

    try {
      await provider.refund(
        providerRef,
        claimed.amountMinor,
        `${claimed.paymentIntentId}:refund:${claimed.refundId}`,
        { refundId: claimed.refundId },
      );
    } catch (error) {
      if (error instanceof RefundRefusedError) {
        return this.settle(tenantId, claimed, { outcome: "refused", reason: error.message });
      }
      logger.warn("refund not confirmed", { ...ids, error: errorName(error) });
      return ok(refundOutput(claimed, "unconfirmed"));
    }
    return this.settle(tenantId, claimed, { outcome: "completed" });
  }

  private reserve(
    paymentIntentId: string,
    tenantId: string,
    amount: Money,
    idempotencyKey?: string,
  ): Promise<Result<RefundSnapshot, DomainError>> {
    return this.transaction<Result<RefundSnapshot, DomainError>>(async (tx) => {
      const intent = await this.deps.intents.findById(paymentIntentId, tenantId, tx);
      if (intent === null) {
        return err(new NotFoundError("Payment intent not found"));
      }

      let outcome: { readonly refund: Refund; readonly isNew: boolean };
      try {
        outcome = intent.requestRefund(
          amount,
          this.deps.idGenerator.generate(),
          this.deps.clock.now(),
          idempotencyKey,
        );
      } catch (error) {
        if (isDomainError(error)) return err(error);
        throw error;
      }

      // Only a genuinely NEW reservation needs persisting — an idempotency-key resume (Phase
      // A.5) returns the exact same already-durable row, unchanged, so writing it again would
      // just churn `version` for no reason.
      if (outcome.isNew) {
        await this.deps.intents.save(intent, tenantId, tx);
      }
      return ok(this.snapshot(intent, outcome.refund));
    });
  }

  /** Stamps `sent_at` and commits it: whoever gets `claimed` back is the one sender. */
  private claim(tenantId: string, row: RefundSnapshot): Promise<Claim> {
    return this.transaction<Claim>(async (tx) => {
      const found = await this.load(tenantId, row, tx);
      if (!found.ok) return { answered: err(found.error) };
      const { intent, refund } = found.value;
      if (refund.status !== "pending") {
        return { answered: refundAnswer(this.snapshot(intent, refund)) };
      }

      const sentAt = this.deps.clock.now();
      try {
        if (!intent.markSent(row.refundId, sentAt)) {
          return { answered: ok(refundOutput(this.snapshot(intent, refund), "unconfirmed")) };
        }
      } catch (error) {
        if (!(error instanceof RefundUnconfirmedError)) throw error;
        // N4: released here and returned, not thrown, so the release commits.
        intent.failRefund(
          row.refundId,
          this.deps.idGenerator.generate(),
          sentAt,
          "never sent: another refund is unconfirmed",
        );
        await this.deps.intents.save(intent, tenantId, tx);
        return { answered: err(error) };
      }
      await this.deps.intents.save(intent, tenantId, tx);
      return { claimed: this.snapshot(intent, refund), sentAt };
    });
  }

  /** The provider cannot be built, so nothing was sent: free the money, unless someone claimed it. */
  private releaseUnsent(
    tenantId: string,
    row: RefundSnapshot,
  ): Promise<Result<RefundPaymentLifecycleOutput, DomainError>> {
    return this.transaction<Result<RefundPaymentLifecycleOutput, DomainError>>(async (tx) => {
      const found = await this.load(tenantId, row, tx);
      if (!found.ok) return err(found.error);
      const { intent, refund } = found.value;
      if (refund.isUnconfirmed) {
        return ok(refundOutput(this.snapshot(intent, refund), "unconfirmed"));
      }
      if (refund.status === "pending") {
        intent.failRefund(
          row.refundId,
          this.deps.idGenerator.generate(),
          this.deps.clock.now(),
          "never sent: provider unavailable",
        );
        await this.deps.intents.save(intent, tenantId, tx);
      }
      return refundAnswer(this.snapshot(intent, refund));
    });
  }

  /** What the provider says became of a sent refund; `undefined` = nothing definite. Outside any transaction. */
  private async readVerdict(
    tenantId: string,
    row: RefundSnapshot,
  ): Promise<ProviderVerdict | undefined> {
    const { providerRef, sentAt, refundId, amountMinor, provider } = row;
    if (providerRef === undefined || sentAt === undefined) return undefined;
    let outcome: RefundOutcome = "unknown";
    try {
      const resolved = await this.deps.providers.resolveForExisting(tenantId, provider);
      if (isRefundOutcomeReader(resolved)) {
        outcome = await resolved.readRefundOutcome({ providerRef, refundId, amountMinor, sentAt });
      }
    } catch (error) {
      logger.warn("refund outcome read failed", {
        tenantId,
        provider,
        refundId,
        error: errorName(error),
      });
    }
    if (outcome === "completed") return { outcome };
    if (outcome === "refused") {
      return { outcome, reason: "the provider reports the refund was not paid" };
    }
    return undefined;
  }

  /** Settles a `pending` row on a definite answer; a row someone else settled is left as it is. */
  private applyVerdict(
    tenantId: string,
    row: RefundSnapshot,
    verdict: ProviderVerdict,
  ): Promise<Result<RefundSnapshot, DomainError>> {
    return this.settling<RefundSnapshot>(tenantId, async (tx) => {
      const found = await this.load(tenantId, row, tx);
      if (!found.ok) return { result: err(found.error) };
      const { intent, refund } = found.value;

      // Phase A.10 (Task 2): no second write, event or mail for a refund already settled.
      if (refund.status !== "pending") {
        if (verdict.outcome === "completed" && refund.status === "failed") {
          // N8: never flip it silently — a person has to look.
          logger.error("provider reports completed for a refund recorded failed", {
            tenantId,
            paymentIntentId: row.paymentIntentId,
            refundId: row.refundId,
          });
        }
        return { result: ok(this.snapshot(intent, refund)) };
      }

      try {
        const eventId = this.deps.idGenerator.generate();
        if (verdict.outcome === "completed") {
          intent.completeRefund(row.refundId, eventId, this.deps.clock.now());
        } else {
          intent.failRefund(row.refundId, eventId, this.deps.clock.now(), verdict.reason);
        }
      } catch (error) {
        if (isDomainError(error)) return { result: err(error) };
        throw error;
      }

      await this.deps.intents.save(intent, tenantId, tx);
      return {
        result: ok(this.snapshot(intent, refund)),
        completed: verdict.outcome === "completed" ? { intent, refund } : undefined,
      };
    });
  }

  /** The staff decision itself, re-checked against the row as it is now (a retry re-runs the check). */
  private decide(
    input: SettleRefundInput,
    note: string,
  ): Promise<Result<SettleRefundOutput, DomainError>> {
    return this.settling<SettleRefundOutput>(input.tenantId, async (tx) => {
      const found = await this.load(input.tenantId, input, tx);
      if (!found.ok) return { result: err(found.error) };
      const { intent, refund } = found.value;
      try {
        intent.settleByStaff(
          input.refundId,
          input.outcome,
          { actorId: input.actorId, note },
          this.deps.idGenerator.generate(),
          this.deps.clock.now(),
        );
      } catch (error) {
        if (isDomainError(error)) return { result: err(error) };
        throw error;
      }
      await this.deps.intents.save(intent, input.tenantId, tx);
      return {
        result: ok(settlementOutput(this.snapshot(intent, refund))),
        completed: refund.status === "completed" ? { intent, refund } : undefined,
      };
    });
  }

  /**
   * A transaction that may complete a refund. Orders and the customer are told after it commits, so
   * no connection is held while they are, and a rolled-back refund is never announced (M11). What to
   * tell is returned by the attempt that committed, never kept outside it.
   */
  private async settling<T>(
    tenantId: string,
    work: (tx: unknown) => Promise<Settled<T>>,
  ): Promise<Result<T, DomainError>> {
    const { result, completed } = await this.transaction<Settled<T>>(work);
    if (completed !== undefined) {
      await notifyBestEffort(this.deps, completed.intent, tenantId, {
        kind: "refund_completed",
        refundId: completed.refund.id.toString(),
        amountMinor: completed.refund.amount.amountMinor,
        currency: completed.refund.amount.currency,
        ...(completed.refund.idempotencyKey === undefined
          ? {}
          : { refundKey: completed.refund.idempotencyKey }),
      });
    }
    return result;
  }

  private read(input: CheckRefundInput): Promise<Result<RefundSnapshot, DomainError>> {
    return this.transaction<Result<RefundSnapshot, DomainError>>(async (tx) => {
      const found = await this.load(input.tenantId, input, tx);
      return found.ok
        ? ok(this.snapshot(found.value.intent, found.value.refund))
        : err(found.error);
    });
  }

  /** Settles and answers as `execute()` does. */
  private async settle(
    tenantId: string,
    row: RefundSnapshot,
    verdict: ProviderVerdict,
  ): Promise<Result<RefundPaymentLifecycleOutput, DomainError>> {
    const applied = await this.applyVerdict(tenantId, row, verdict);
    return applied.ok ? refundAnswer(applied.value) : err(applied.error);
  }

  private async load(
    tenantId: string,
    at: { readonly paymentIntentId: string; readonly refundId: string },
    tx: unknown,
  ): Promise<Result<{ intent: PaymentIntent; refund: Refund }, DomainError>> {
    const intent = await this.deps.intents.findById(at.paymentIntentId, tenantId, tx);
    if (intent === null) return err(new NotFoundError("Payment intent not found"));
    const refund = intent.findRefund(at.refundId);
    if (refund === undefined) return err(new NotFoundError("Refund not found"));
    return ok({ intent, refund });
  }

  /** One committed transaction, retried from a fresh read when another writer won the version race. */
  private transaction<T>(work: (tx: unknown) => Promise<T>): Promise<T> {
    return withConcurrencyRetry(RefundPaymentLifecycle.MAX_CONCURRENCY_RETRIES, () =>
      this.deps.unitOfWork.run<T>(work),
    );
  }

  private snapshot(intent: PaymentIntent, refund: Refund): RefundSnapshot {
    return {
      paymentIntentId: intent.id.toString(),
      intentStatus: intent.status.value,
      provider: intent.provider,
      providerRef: intent.providerTransactionRef ?? intent.pspReference?.value,
      refundId: refund.id.toString(),
      refundStatus: refund.status,
      amountMinor: refund.amount.amountMinor,
      currency: refund.amount.currency,
      sentAt: refund.sentAt,
      settledBy: refund.settledBy,
      canSettle: refund.canSettle(this.deps.clock.now()),
    };
  }
}
