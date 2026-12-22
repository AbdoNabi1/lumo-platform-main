import type { UseCase } from "@platform/application";
import { Guard, isDomainError } from "@platform/domain";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, NotFoundError } from "@platform/utils";
import type { ReturnStatusOutput } from "./create-return-request.use-case";
import {
  notifyBestEffort,
  type ReturnIdInput,
  type ReturnLifecycleDeps,
} from "./return-lifecycle.use-cases";
import { requireActorId } from "./require-actor";
import { staleReturn } from "./return-stale";
import { withTransactionRetry } from "./transaction-retry";

export interface InspectItemsInput extends ReturnIdInput {
  readonly itemRef: string;
  readonly passed: boolean;
  /** The full requested quantity of the line, confirmed by the inspector (required; a partial line is never recorded). */
  readonly confirmedQuantity: number;
  /** The authenticated inspector (the facade names it; never a body field). */
  readonly actorId: string;
  readonly note?: string;
  readonly expectedVersion?: number;
}

export interface InspectItemsOutput extends ReturnStatusOutput {
  /** False for an exact repeat of a fully recorded inspection: nothing was written. */
  readonly changed: boolean;
  /** True only in the one call whose save moved the return to `inspection_completed`. */
  readonly completed: boolean;
  readonly version: number;
}

/**
 * Records ONE line's inspection by an authenticated inspector who confirms the line's full quantity
 * (`POST /returns/:id/inspection`). The aggregate decides everything (membership by canonical reference, exact quantity,
 * replay vs conflict, re-attestation of pre-wave entries, completion exactly once when every line carries full
 * evidence); this use case adds the replay-before-stale ordering and the retry. Two concurrent last inspections race on
 * the version compare-and-swap: the loser reloads, sees the winner's entry and completes nothing twice.
 */
export class InspectItems implements UseCase<InspectItemsInput, InspectItemsOutput, DomainError> {
  private readonly deps: ReturnLifecycleDeps;

  constructor(deps: ReturnLifecycleDeps) {
    this.deps = deps;
  }

  async execute(input: InspectItemsInput): Promise<Result<InspectItemsOutput, DomainError>> {
    const itemRef = Guard.againstEmpty(input.itemRef, "itemRef");
    if (!itemRef.ok) return err(itemRef.error);
    const actor = requireActorId(input.actorId);
    if (!actor.ok) return err(actor.error);

    return withTransactionRetry(5, () =>
      this.deps.unitOfWork.run<Result<InspectItemsOutput, DomainError>>(
        input.tenantId,
        async (tx) => {
          const returnRequest = await this.deps.returns.findById(
            input.returnId,
            input.tenantId,
            tx,
          );
          if (returnRequest === null) return err(new NotFoundError("Return request not found"));

          if (returnRequest.isInspectionReplay(input)) {
            return ok({
              returnId: returnRequest.id.toString(),
              status: returnRequest.status.value,
              changed: false,
              completed: false,
              version: returnRequest.version,
            });
          }
          if (
            input.expectedVersion !== undefined &&
            input.expectedVersion !== returnRequest.version
          ) {
            return err(staleReturn(returnRequest, input.expectedVersion));
          }

          let outcome;
          try {
            outcome = returnRequest.recordInspection(
              {
                itemRef: input.itemRef,
                passed: input.passed,
                confirmedQuantity: input.confirmedQuantity,
                actorId: actor.value,
                ...(input.note === undefined ? {} : { note: input.note }),
              },
              this.deps.idGenerator.generate(),
              this.deps.clock.now(),
            );
          } catch (error) {
            if (isDomainError(error)) return err(error);
            throw error;
          }

          if (!outcome.changed) {
            return ok({
              returnId: returnRequest.id.toString(),
              status: returnRequest.status.value,
              changed: false,
              completed: false,
              version: returnRequest.version,
            });
          }
          await this.deps.returns.save(returnRequest, input.tenantId, tx);
          if (outcome.completed) await notifyBestEffort(this.deps, returnRequest, input.tenantId);
          return ok({
            returnId: returnRequest.id.toString(),
            status: returnRequest.status.value,
            changed: true,
            completed: outcome.completed,
            version: returnRequest.version + 1,
          });
        },
      ),
    );
  }
}
