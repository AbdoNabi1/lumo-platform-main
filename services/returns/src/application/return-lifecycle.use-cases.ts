import type { UseCase } from "@platform/application";
import type { Clock, IdGenerator } from "@platform/contracts";
import { Guard, isDomainError } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";
import {
  ConcurrencyError,
  type DomainError,
  NotFoundError,
  ValidationError,
} from "@platform/utils";
import { ReturnRefusalError } from "../domain/errors";
import type { ReturnRequest } from "../domain/return-request";
import type { ReturnRequestRepository } from "../domain/return-request-repository";
import { namedActionForEdge } from "../domain/value-objects/named-return-actions";
import { RefundDecision, type ResolutionOutcome } from "../domain/value-objects/refund-decision";
import { normalizeNote } from "../domain/value-objects/return-receipt";
import { canTransitionReturn, type ReturnStatusValue } from "../domain/value-objects/return-status";
import type { ReturnStatusOutput } from "./create-return-request.use-case";
import type {
  NotificationPort,
  OrdersPort,
  PaymentsPort,
  RefundRequestResult,
  RefundVerificationPort,
  ReturnRefundAttempts,
  ShippingPort,
  TenantScopedUnitOfWork,
} from "./ports";
import { requireActorId } from "./require-actor";

/**
 * Bounded retry on optimistic-lock conflicts only (Phase A.18, reusing the shape Payments'
 * `withConcurrencyRetry` established in Phase A.4/A.8 — duplicated locally per this codebase's
 * established convention, not shared across packages) — `PrismaReturnRequestRepository.save`
 * throws `ConcurrencyError` when a concurrent writer already advanced the row's `version`; that is
 * expected/recoverable (two racing warehouse callbacks for the same return), so the whole
 * read-check-write attempt is retried from scratch against the now-current row. Any other error
 * (including a Result-channel domain rejection, which is returned not thrown) propagates immediately.
 */
async function withConcurrencyRetry<T>(maxAttempts: number, attempt: () => Promise<T>): Promise<T> {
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

export interface ReturnIdInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly returnId: string;
}

export interface AdvanceReturnInput extends ReturnIdInput {
  readonly toStatus: ReturnStatusValue;
  /** Close although the decided refund was never paid: who decided that (never a body field) and why. */
  readonly withoutRefund?: { readonly note: string; readonly actorId: string };
}

export interface DecideApprovalInput extends ReturnIdInput {
  readonly approved: boolean;
  readonly note?: string;
}

export interface GenerateRmaInput extends ReturnIdInput {
  readonly rmaNumber: string;
}

export interface ReturnLifecycleDeps {
  readonly returns: ReturnRequestRepository;
  readonly unitOfWork: TenantScopedUnitOfWork;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  readonly ordersPort?: OrdersPort;
  readonly notifications?: NotificationPort;
}

export async function notifyBestEffort(
  deps: ReturnLifecycleDeps,
  returnRequest: ReturnRequest,
  tenantId: string,
): Promise<void> {
  try {
    await deps.ordersPort?.reportReturnOutcome(
      returnRequest.orderRef,
      returnRequest.status.value,
      tenantId,
    );
    await deps.notifications?.notify(returnRequest.orderRef, returnRequest.status.value, tenantId);
  } catch {
    // Best-effort: a reference-only notification failure never fails the transition's own result.
  }
}

export interface AdvanceReturnDeps extends ReturnLifecycleDeps {
  readonly paymentsPort: PaymentsPort;
}

/**
 * Generic validated transition. It may only CLOSE a return (a graph-valid edge to `closed`): every other graph-valid edge
 * carries evidence a bare status change cannot supply (a decision, an RMA, a receipt, a full inspection, a stock outcome),
 * so it is refused with `USE_NAMED_ACTION` naming the action that owns it. A graph-INVALID edge keeps its 409
 * `BusinessRuleError`. Fans out Orders/Notifications best-effort.
 *
 * A return whose refund was decided closes only once Payments says it is paid, or when a named person closes it without
 * a refund, which is refused while the money may be on its way.
 */
export class AdvanceReturn implements UseCase<AdvanceReturnInput, ReturnStatusOutput, DomainError> {
  private readonly deps: AdvanceReturnDeps;

  constructor(deps: AdvanceReturnDeps) {
    this.deps = deps;
  }

  async execute(input: AdvanceReturnInput): Promise<Result<ReturnStatusOutput, DomainError>> {
    if (input.withoutRefund !== undefined) {
      const actor = requireActorId(input.withoutRefund.actorId);
      if (!actor.ok) return err(actor.error);
      const note = normalizeNote(input.withoutRefund.note);
      if (!note.ok) return err(note.error);
    }
    if (input.toStatus !== "closed") return this.advance(input);

    const returnRequest = await this.deps.unitOfWork.run(input.tenantId, (tx) =>
      this.deps.returns.findById(input.returnId, input.tenantId, tx),
    );
    if (returnRequest === null) return err(new NotFoundError("Return request not found"));
    if (returnRequest.status.value !== "refund_requested") return this.advance(input);

    // Outside any transaction, and a failed read refuses the close: it never reads as "paid" or as "not started".
    const returnId = returnRequest.id.toString();
    const refunds = (
      await this.deps.paymentsPort.readRefunds(returnRequest.orderRef, [returnId], input.tenantId)
    ).get(returnId);
    if (refunds === undefined) throw new Error("Payments did not answer for this return");
    if (refunds.settlement === "completed") return this.advance(input);
    if (input.withoutRefund === undefined) {
      return err(
        new ReturnRefusalError(
          "RETURN_REFUND_NOT_COMPLETED",
          "the decided refund is not paid yet, so the return stays open",
        ),
      );
    }
    return this.closeWithoutRefund(input, input.withoutRefund, refunds);
  }

  /** On the return as it is now, so a refund someone started while Payments was being read is seen. */
  private closeWithoutRefund(
    input: AdvanceReturnInput,
    decision: { readonly note: string; readonly actorId: string },
    refunds: ReturnRefundAttempts,
  ): Promise<Result<ReturnStatusOutput, DomainError>> {
    return withConcurrencyRetry(5, () =>
      this.deps.unitOfWork.run<Result<ReturnStatusOutput, DomainError>>(
        input.tenantId,
        async (tx) => {
          const current = await this.deps.returns.findById(input.returnId, input.tenantId, tx);
          if (current === null) return err(new NotFoundError("Return request not found"));
          const now = this.deps.clock.now();
          if (
            refunds.settlement === "unconfirmed" ||
            refunds.openMayStillBeSent ||
            current.refundMayBeOnItsWay(refunds, now)
          ) {
            return err(
              new ReturnRefusalError(
                "REFUND_UNCONFIRMED",
                "the refund may have been sent, so the return cannot be closed without it yet",
              ),
            );
          }
          try {
            current.closeWithoutRefund(
              decision.actorId,
              decision.note,
              this.deps.idGenerator.generate(),
              now,
            );
          } catch (error) {
            if (isDomainError(error)) return err(error);
            throw error;
          }
          await this.deps.returns.save(current, input.tenantId, tx);
          await notifyBestEffort(this.deps, current, input.tenantId);
          return ok({ returnId: current.id.toString(), status: current.status.value });
        },
      ),
    );
  }

  private advance(input: AdvanceReturnInput): Promise<Result<ReturnStatusOutput, DomainError>> {
    return this.deps.unitOfWork.run<Result<ReturnStatusOutput, DomainError>>(
      input.tenantId,
      async (tx) => {
        const returnRequest = await this.deps.returns.findById(input.returnId, input.tenantId, tx);
        if (returnRequest === null) {
          return err(new NotFoundError("Return request not found"));
        }

        const fromStatus = returnRequest.status.value;
        const action = namedActionForEdge(fromStatus, input.toStatus);
        if (action !== undefined) {
          return err(
            new ReturnRefusalError(
              "USE_NAMED_ACTION",
              `moving a return from "${fromStatus}" to "${input.toStatus}" is done with its own action (${action})`,
              { details: { fromStatus, toStatus: input.toStatus, action } },
            ),
          );
        }

        try {
          returnRequest.transition(
            input.toStatus,
            this.deps.idGenerator.generate(),
            this.deps.clock.now(),
          );
        } catch (error) {
          if (isDomainError(error)) return err(error);
          throw error;
        }

        await this.deps.returns.save(returnRequest, input.tenantId, tx);
        await notifyBestEffort(this.deps, returnRequest, input.tenantId);
        return ok({ returnId: returnRequest.id.toString(), status: returnRequest.status.value });
      },
    );
  }
}

/** Approves or rejects a return request. */
export class DecideApproval implements UseCase<
  DecideApprovalInput,
  ReturnStatusOutput,
  DomainError
> {
  private readonly deps: ReturnLifecycleDeps;

  constructor(deps: ReturnLifecycleDeps) {
    this.deps = deps;
  }

  async execute(input: DecideApprovalInput): Promise<Result<ReturnStatusOutput, DomainError>> {
    return this.deps.unitOfWork.run<Result<ReturnStatusOutput, DomainError>>(
      input.tenantId,
      async (tx) => {
        const returnRequest = await this.deps.returns.findById(input.returnId, input.tenantId, tx);
        if (returnRequest === null) {
          return err(new NotFoundError("Return request not found"));
        }

        try {
          if (input.approved) {
            returnRequest.approve(
              this.deps.idGenerator.generate(),
              this.deps.clock.now(),
              input.note,
            );
          } else {
            returnRequest.reject(
              this.deps.idGenerator.generate(),
              this.deps.clock.now(),
              input.note,
            );
          }
        } catch (error) {
          if (isDomainError(error)) return err(error);
          throw error;
        }

        await this.deps.returns.save(returnRequest, input.tenantId, tx);
        await notifyBestEffort(this.deps, returnRequest, input.tenantId);
        return ok({ returnId: returnRequest.id.toString(), status: returnRequest.status.value });
      },
    );
  }
}

/** Generates the RMA number for an approved return and transitions to `rma_generated`. */
export class GenerateRma implements UseCase<GenerateRmaInput, ReturnStatusOutput, DomainError> {
  private readonly deps: ReturnLifecycleDeps;

  constructor(deps: ReturnLifecycleDeps) {
    this.deps = deps;
  }

  async execute(input: GenerateRmaInput): Promise<Result<ReturnStatusOutput, DomainError>> {
    const rmaNumber = Guard.againstEmpty(input.rmaNumber, "rmaNumber");
    if (!rmaNumber.ok) return err(rmaNumber.error);

    return this.deps.unitOfWork.run<Result<ReturnStatusOutput, DomainError>>(
      input.tenantId,
      async (tx) => {
        const returnRequest = await this.deps.returns.findById(input.returnId, input.tenantId, tx);
        if (returnRequest === null) {
          return err(new NotFoundError("Return request not found"));
        }

        try {
          returnRequest.generateRma(
            input.rmaNumber,
            this.deps.idGenerator.generate(),
            this.deps.clock.now(),
          );
        } catch (error) {
          if (isDomainError(error)) return err(error);
          throw error;
        }

        await this.deps.returns.save(returnRequest, input.tenantId, tx);
        await notifyBestEffort(this.deps, returnRequest, input.tenantId);
        return ok({ returnId: returnRequest.id.toString(), status: returnRequest.status.value });
      },
    );
  }
}

export interface ReceivePackageInput extends ReturnIdInput {
  readonly source: string;
  readonly callbackId: string;
  /** The authenticated staff member the facade names (never a caller-supplied callback string). */
  readonly actorId: string;
}

export interface ReceivePackageOutput extends ReturnStatusOutput {
  readonly duplicate: boolean;
}

export interface ReceivePackageDeps extends ReturnLifecycleDeps {
  /**
   * OPTIONAL and never defaulted to a stub: the legacy receipt stays an explicitly UNVERIFIED staff receipt. When a real
   * Shipping port is supplied it is asked (inside the transaction, as before) and may refuse; the receipt is
   * `legacy_staff_receipt` either way and never claims carrier verification.
   */
  readonly shippingPort?: ShippingPort;
}

/**
 * The LEGACY `/receive` route (kept for older clients): records an unverified staff receipt — the evidence kind is
 * `legacy_staff_receipt`, which can never satisfy a restock and can never be turned into manual evidence by any input
 * (`mark-received` is the only writer of manual receipts). The dedup namespace is its own (`legacy_staff_v2|` + a colon-free JSON tuple, disjoint from every pre-wave `source:callbackId`), replay is a
 * 200 `duplicate` that rewrites nothing, then the return transitions to `package_received`.
 *
 * Phase A.18 (Task 7/9, dedup-store transaction-boundary hardening): the dedup check used to be a
 * separate `ProcessedWarehouseCallbackStore` whose `markProcessed()` write had no `tx` parameter —
 * it could not commit atomically with `returns.save()` (A.17 §14). Fixed by Option B (Task 7): the
 * dedup signal is now derived directly from `returnRequest.attempts` — the SAME `findById(tx)` read
 * and SAME `save(returnRequest, tx)` write already used for the rest of the aggregate, matching this
 * codebase's own `Coupons`/`Loyalty` aggregates. "Processed" is now a committed row in the return's
 * own attempt log, so a dedup marker can never survive a rolled-back write (Scenario C) and can
 * never be lost while the aggregate write survives (Scenario B) — both are literally the same write.
 *
 * Unlike Automation's `TriggerWorkflow.dispatch()`, `ShippingPort.verifyReturnShipment()` is
 * documented as reference-only/read-only (returns a boolean, mutates nothing on the Shipping side)
 * — so, unlike Automation, this fix deliberately does NOT also split the call out of the open
 * transaction into a separate reserve/settle pair: there is no mutating external side effect to
 * duplicate, only a redundant read, which is an accepted, low-severity residual (documented in the
 * final report, not fixed — introducing a new durable intermediate `ReturnStatus` purely to move a
 * read-only call outside the tx would be exactly the "new infrastructure it doesn't need" this
 * phase's Absolute Constraints forbid speculatively adding).
 */
export class ReceivePackage implements UseCase<
  ReceivePackageInput,
  ReceivePackageOutput,
  DomainError
> {
  private static readonly MAX_CONCURRENCY_RETRIES = 5;
  private readonly deps: ReceivePackageDeps;

  constructor(deps: ReceivePackageDeps) {
    this.deps = deps;
  }

  async execute(input: ReceivePackageInput): Promise<Result<ReceivePackageOutput, DomainError>> {
    const source = Guard.againstEmpty(input.source, "source");
    if (!source.ok) return err(source.error);
    const callbackId = Guard.againstEmpty(input.callbackId, "callbackId");
    if (!callbackId.ok) return err(callbackId.error);

    const actorId = Guard.againstEmpty(input.actorId, "actorId");
    if (!actorId.ok) return err(actorId.error);

    return withConcurrencyRetry(ReceivePackage.MAX_CONCURRENCY_RETRIES, () =>
      this.deps.unitOfWork.run<Result<ReceivePackageOutput, DomainError>>(
        input.tenantId,
        async (tx) => {
          const returnRequest = await this.deps.returns.findById(
            input.returnId,
            input.tenantId,
            tx,
          );
          if (returnRequest === null) {
            return err(new NotFoundError("Return request not found"));
          }

          const callback = returnRequest.legacyCallbackState(input.source, input.callbackId);
          if (callback === "replayed") {
            return ok({
              returnId: returnRequest.id.toString(),
              status: returnRequest.status.value,
              duplicate: true,
            });
          }
          if (callback === "ambiguous") {
            // a genuinely pre-wave `source:callbackId` row that this request could equally be or not be: never guess
            return err(
              new ReturnRefusalError(
                "RETURN_REVIEW_REQUIRED",
                "a stored legacy callback of this return cannot be told apart from this request and needs a manual review",
                {
                  details: {
                    orderRef: returnRequest.orderRef,
                    reasons: [
                      {
                        code: "LEGACY_CALLBACK_AMBIGUOUS",
                        returnId: returnRequest.id.toString(),
                      },
                    ],
                  },
                },
              ),
            );
          }

          if (this.deps.shippingPort !== undefined) {
            const verified = await this.deps.shippingPort.verifyReturnShipment(
              returnRequest.orderRef,
              input.tenantId,
            );
            if (!verified) {
              return err(new ValidationError("Return shipment could not be verified", []));
            }
          }

          try {
            returnRequest.receiveLegacy(
              input.actorId,
              input.source,
              input.callbackId,
              this.deps.idGenerator.generate(),
              this.deps.clock.now(),
            );
          } catch (error) {
            if (isDomainError(error)) return err(error);
            throw error;
          }

          await this.deps.returns.save(returnRequest, input.tenantId, tx);
          await notifyBestEffort(this.deps, returnRequest, input.tenantId);
          return ok({
            returnId: returnRequest.id.toString(),
            status: returnRequest.status.value,
            duplicate: false,
          });
        },
      ),
    );
  }
}

export interface DecideResolutionInput extends ReturnIdInput {
  readonly outcome: ResolutionOutcome;
  readonly amountMinor?: number;
  readonly currency?: string;
}

export interface DecideResolutionDeps extends ReturnLifecycleDeps {
  readonly paymentsPort: PaymentsPort;
  /**
   * Gates a staff-decided refund amount against the order's refundable ceiling (Phase A.1, F-04).
   * Optional: when unwired, behavior is unchanged from before this field existed — same convention
   * as Orders' `paymentVerification` (Sprint A1 Task 5).
   */
  readonly refundVerification?: RefundVerificationPort;
}

/** The refusal that names what happened to a refund's money; nothing for a paid one. */
export function refundRefusal(result: RefundRequestResult): ReturnRefusalError | undefined {
  switch (result.state) {
    case "completed":
      return undefined;
    case "unconfirmed":
      return new ReturnRefusalError(
        "REFUND_UNCONFIRMED",
        "the refund was sent and is not confirmed yet",
      );
    case "blocked":
      return new ReturnRefusalError(
        "REFUND_UNCONFIRMED",
        "another refund on this payment is not confirmed yet, so this one was not sent",
      );
    case "refused":
      return new ReturnRefusalError("REFUND_REFUSED", "the refund was refused; nothing was paid");
    case "not_possible":
      return new ReturnRefusalError(
        "RETURN_REFUND_NOT_POSSIBLE",
        "no payment of this order has enough left to refund; nothing was sent",
      );
  }
}

/**
 * Records the chosen resolution (refund/replacement/repair) and transitions accordingly. For
 * `refund`, requests it from Payments (`PaymentsPort.requestRefund`, retry-safe idempotency key)
 * after an optional `RefundVerificationPort` check — Returns itself never calculates the
 * refundable amount, only bounds the caller-provided one against it.
 *
 * Phase A.13.1 (Returns refund transaction-boundary closure): the resolution decision (the
 * `refund_requested`/`replacement_requested`/`repair_requested` transition and its persistence)
 * is committed in its own transaction BEFORE `PaymentsPort.requestRefund` is ever called. Pre-fix,
 * the whole call — including the nested Payments reserve/PSP-call/settle chain and the live Stripe
 * HTTP round-trip — ran inside this use case's own open Prisma transaction, holding a DB connection
 * for the full external-call duration. `requestRefund` (and the PSP call it makes) is unchanged
 * internally (Phase A.4's reserve → PSP → settle split already keeps ITS OWN transactions short);
 * only the point at which Returns invokes it moved from "inside my transaction" to "after my
 * transaction has committed". See PHASE_A13_1_RETURNS_REFUND_TRANSACTION_BOUNDARY_CLOSURE_REPORT.md.
 *
 * A refund is not decided at all while a refund on the order is unconfirmed (`RETURN_REFUND_BLOCKED`).
 * Once decided, the decision stays whatever Payments answers; anything but a paid refund is answered
 * as a refusal with its own code, never as success.
 */
export class DecideResolution implements UseCase<
  DecideResolutionInput,
  ReturnStatusOutput,
  DomainError
> {
  private readonly deps: DecideResolutionDeps;

  constructor(deps: DecideResolutionDeps) {
    this.deps = deps;
  }

  async execute(input: DecideResolutionInput): Promise<Result<ReturnStatusOutput, DomainError>> {
    const decision = RefundDecision.create(input.outcome, input.amountMinor, input.currency);
    if (!decision.ok) return err(decision.error);

    // Narrowed once, reused both inside the transaction (eligibility check) and after it commits
    // (the actual refund request) — `RefundDecision.create` above already guarantees these are
    // defined whenever `input.outcome === "refund"`, so this is the same condition as before,
    // just evaluated once instead of twice.
    const refundRequest =
      input.outcome === "refund" && input.amountMinor !== undefined && input.currency !== undefined
        ? { amountMinor: input.amountMinor, currency: input.currency }
        : undefined;

    if (refundRequest !== undefined) {
      const refused = await this.refuseWhileUnconfirmed(input);
      if (refused !== undefined) return err(refused);
    }

    const committed = await this.deps.unitOfWork.run<Result<ReturnRequest, DomainError>>(
      input.tenantId,
      async (tx) => {
        const returnRequest = await this.deps.returns.findById(input.returnId, input.tenantId, tx);
        if (returnRequest === null) {
          return err(new NotFoundError("Return request not found"));
        }

        if (refundRequest !== undefined && this.deps.refundVerification !== undefined) {
          const refundable = await this.deps.refundVerification.isRefundable(
            returnRequest.orderRef,
            refundRequest.amountMinor,
            refundRequest.currency,
            input.tenantId,
          );
          if (!refundable) {
            return err(
              new ValidationError("Refund amount exceeds the refundable amount for this order", [
                { field: "amountMinor", message: "could not be verified against Payments/Orders" },
              ]),
            );
          }
        }

        try {
          returnRequest.decideResolution(
            decision.value,
            this.deps.idGenerator.generate(),
            this.deps.clock.now(),
          );
        } catch (error) {
          if (isDomainError(error)) return err(error);
          throw error;
        }

        await this.deps.returns.save(returnRequest, input.tenantId, tx);

        // Non-refund outcomes have no external call left to make — notify now, exactly as before
        // this phase (unchanged code path, still inside the transaction).
        if (refundRequest === undefined) {
          await notifyBestEffort(this.deps, returnRequest, input.tenantId);
        }

        return ok(returnRequest);
      },
    );

    if (!committed.ok) return committed;
    const returnRequest = committed.value;

    if (refundRequest !== undefined) {
      // Outside the transaction: the resolution decision above is already durably committed, so
      // nothing Payments answers rolls it back. A technical failure still rejects.
      const refund = await this.deps.paymentsPort.requestRefund(
        returnRequest.orderRef,
        refundRequest.amountMinor,
        refundRequest.currency,
        `${returnRequest.id.toString()}:refund`,
        input.tenantId,
      );
      await notifyBestEffort(this.deps, returnRequest, input.tenantId);
      const refused = refundRefusal(refund);
      if (refused !== undefined) return err(refused);
    }

    return ok({ returnId: returnRequest.id.toString(), status: returnRequest.status.value });
  }

  /**
   * Asked only while a refund can still be decided. A return already decided goes on to be refused by
   * its status: `RETURN_REFUND_BLOCKED` tells the caller that nothing was decided, which would be false.
   */
  private async refuseWhileUnconfirmed(input: ReturnIdInput): Promise<DomainError | undefined> {
    const returnRequest = await this.deps.unitOfWork.run(input.tenantId, (tx) =>
      this.deps.returns.findById(input.returnId, input.tenantId, tx),
    );
    if (returnRequest === null) return new NotFoundError("Return request not found");
    if (!canTransitionReturn(returnRequest.status.value, "refund_requested")) return undefined;

    const returnId = returnRequest.id.toString();
    const refunds = await this.deps.paymentsPort.readRefunds(
      returnRequest.orderRef,
      [returnId],
      input.tenantId,
    );
    return refunds.get(returnId)?.orderHasUnconfirmed === true
      ? new ReturnRefusalError(
          "RETURN_REFUND_BLOCKED",
          "a refund on this order is not confirmed yet; nothing was decided",
        )
      : undefined;
  }
}
