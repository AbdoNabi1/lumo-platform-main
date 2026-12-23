import type { UseCase } from "@platform/application";
import { isDomainError } from "@platform/domain";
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

export interface RejectItemsInput extends ReturnIdInput {
  /** The authenticated staff member (the facade names it; never a body field). */
  readonly actorId: string;
  readonly note?: string;
  readonly expectedVersion?: number;
}

export interface RejectItemsOutput extends ReturnStatusOutput {
  readonly version: number;
}

/**
 * Rejects the inspected items (`POST /returns/:id/reject-items`, `inspection_completed` -> `items_rejected`): stores who,
 * when and the note, never touches stock, never invents receipt or inspection evidence. An exact repeat of the recorded
 * rejection is a 200 that writes nothing (checked BEFORE a stale `expectedVersion` is refused); a repeat with another
 * note is the generic status conflict.
 */
export class RejectItems implements UseCase<RejectItemsInput, RejectItemsOutput, DomainError> {
  private readonly deps: ReturnLifecycleDeps;

  constructor(deps: ReturnLifecycleDeps) {
    this.deps = deps;
  }

  execute(input: RejectItemsInput): Promise<Result<RejectItemsOutput, DomainError>> {
    const actor = requireActorId(input.actorId);
    if (!actor.ok) return Promise.resolve(err(actor.error));
    return withTransactionRetry(5, () =>
      this.deps.unitOfWork.run<Result<RejectItemsOutput, DomainError>>(
        input.tenantId,
        async (tx) => {
          const returnRequest = await this.deps.returns.findById(
            input.returnId,
            input.tenantId,
            tx,
          );
          if (returnRequest === null) return err(new NotFoundError("Return request not found"));

          if (returnRequest.isRejectionReplay(input.note)) {
            return ok({
              returnId: returnRequest.id.toString(),
              status: returnRequest.status.value,
              version: returnRequest.version,
            });
          }
          if (
            input.expectedVersion !== undefined &&
            input.expectedVersion !== returnRequest.version
          ) {
            return err(staleReturn(returnRequest, input.expectedVersion));
          }

          try {
            returnRequest.rejectItems(
              input.note,
              this.deps.idGenerator.generate(),
              this.deps.clock.now(),
              actor.value,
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
            version: returnRequest.version + 1,
          });
        },
      ),
    );
  }
}
