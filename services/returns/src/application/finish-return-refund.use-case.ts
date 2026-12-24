import type { UseCase } from "@platform/application";
import type { Clock } from "@platform/contracts";
import { isDomainError } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, NotFoundError } from "@platform/utils";
import { ReturnRefusalError } from "../domain/errors";
import type { ReturnRequest } from "../domain/return-request";
import type { ReturnRequestRepository } from "../domain/return-request-repository";
import { normalizeNote } from "../domain/value-objects/return-receipt";
import type { PaymentsPort, ReturnRefundAttempts, TenantScopedUnitOfWork } from "./ports";
import { requireActorId } from "./require-actor";
import { refundRefusal, type ReturnIdInput } from "./return-lifecycle.use-cases";
import { withTransactionRetry } from "./transaction-retry";

export interface FinishReturnRefundInput extends ReturnIdInput {
  /** The authenticated staff member (the facade names it; never a body field). */
  readonly actorId: string;
  /** Their word that an earlier failure, which does not prove it, really paid nothing. */
  readonly previousNotPaid?: { readonly note: string };
}

export type FinishReturnRefundOutput = {
  readonly returnId: string;
  readonly amountMinor: number;
  readonly currency: string;
} & (
  | { readonly state: "completed" }
  /** Sent, and nobody knows yet whether it was paid: NOT success. */
  | { readonly state: "unconfirmed"; readonly refundId: string }
);

export interface FinishReturnRefundDeps {
  readonly returns: ReturnRequestRepository;
  readonly unitOfWork: TenantScopedUnitOfWork;
  readonly clock: Clock;
  readonly paymentsPort: PaymentsPort;
}

/** The open attempt is continued; otherwise a new one is numbered by how many there were. The first has no number. */
function nextAttempt(
  returnId: string,
  refunds: ReturnRefundAttempts,
): { readonly key: string; readonly attempt: number } {
  if (refunds.openKey !== null) {
    return {
      key: refunds.openKey,
      attempt: Number(/:refund:(\d+)$/i.exec(refunds.openKey)?.[1] ?? 0),
    };
  }
  const attempt = refunds.attempts;
  return { key: `${returnId}:refund${attempt === 0 ? "" : `:${attempt}`}`, attempt };
}

/**
 * Sends a refund that was decided and never paid (`POST /returns/:id/refund/finish`), for exactly the decided amount.
 * Safe to repeat: a paid refund is answered and not sent again, an open one is continued under its own key, and two
 * presses at once use the same key, of which Payments sends one. No transaction is open while Payments is called.
 */
export class FinishReturnRefund implements UseCase<
  FinishReturnRefundInput,
  FinishReturnRefundOutput,
  DomainError
> {
  private readonly deps: FinishReturnRefundDeps;

  constructor(deps: FinishReturnRefundDeps) {
    this.deps = deps;
  }

  async execute(
    input: FinishReturnRefundInput,
  ): Promise<Result<FinishReturnRefundOutput, DomainError>> {
    const actor = requireActorId(input.actorId);
    if (!actor.ok) return err(actor.error);
    // `undefined` when there is no confirmation; a blank one is refused, not ignored
    const confirmation = normalizeNote(input.previousNotPaid?.note);
    if (!confirmation.ok) return err(confirmation.error);

    const returnRequest = await this.deps.unitOfWork.run(input.tenantId, (tx) =>
      this.deps.returns.findById(input.returnId, input.tenantId, tx),
    );
    if (returnRequest === null) return err(new NotFoundError("Return request not found"));

    const { outcome, amountMinor, currency } = returnRequest.refundDecision ?? {};
    if (outcome !== "refund" || amountMinor === undefined || currency === undefined) {
      return err(
        new ReturnRefusalError(
          "RETURN_REFUND_NOT_DECIDED",
          "no refund was decided for this return; nothing was sent",
        ),
      );
    }

    const returnId = returnRequest.id.toString();
    const { orderRef } = returnRequest;
    const refunds = (
      await this.deps.paymentsPort.readRefunds(orderRef, [returnId], input.tenantId)
    ).get(returnId);
    if (refunds === undefined) throw new Error("Payments did not answer for this return");
    const answer = { returnId, amountMinor, currency };
    if (refunds.settlement === "completed") return ok({ ...answer, state: "completed" });

    const needsConfirmation = refunds.unproven && refunds.openKey === null;
    if (needsConfirmation && confirmation.value === undefined) {
      return err(
        new ReturnRefusalError(
          "RETURN_REFUND_UNPROVEN",
          "an earlier refund failed without proof that nothing was paid; check it with the payment provider first",
        ),
      );
    }

    const { key, attempt } = nextAttempt(returnId, refunds);
    const recorded = await this.record(
      input,
      actor.value,
      attempt,
      needsConfirmation ? confirmation.value : undefined,
    );
    if (!recorded.ok) return recorded;

    const refund = await this.deps.paymentsPort.requestRefund(
      orderRef,
      amountMinor,
      currency,
      key,
      input.tenantId,
    );
    if (refund.state === "unconfirmed") return ok({ ...answer, ...refund });
    const refused = refundRefusal(refund);
    return refused === undefined ? ok({ ...answer, state: "completed" }) : err(refused);
  }

  /** Under the version check, on the return as it is now: one closed in the meantime sends nothing. */
  private record(
    input: ReturnIdInput,
    actorId: string,
    attempt: number,
    notPaidNote: string | undefined,
  ): Promise<Result<ReturnRequest, DomainError>> {
    return withTransactionRetry(5, () =>
      this.deps.unitOfWork.run<Result<ReturnRequest, DomainError>>(input.tenantId, async (tx) => {
        const current = await this.deps.returns.findById(input.returnId, input.tenantId, tx);
        if (current === null) return err(new NotFoundError("Return request not found"));
        try {
          current.recordRefundFinish(actorId, this.deps.clock.now(), attempt, notPaidNote);
        } catch (error) {
          if (isDomainError(error)) return err(error);
          throw error;
        }
        await this.deps.returns.save(current, input.tenantId, tx);
        return ok(current);
      }),
    );
  }
}
