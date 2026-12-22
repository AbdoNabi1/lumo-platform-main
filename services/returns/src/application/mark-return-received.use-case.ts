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

export interface MarkReceivedInput extends ReturnIdInput {
  /** The authenticated staff member (the facade names it; never a body field). */
  readonly actorId: string;
  readonly note?: string;
  readonly expectedVersion?: number;
}

export interface MarkReceivedOutput extends ReturnStatusOutput {
  /** True when the same manual facts were already recorded: nothing was written. */
  readonly duplicate: boolean;
  /** The return's version after this call (unchanged for a replay). */
  readonly version: number;
}

/**
 * Staff attest that the returned package physically arrived (`POST /returns/:id/mark-received`): the ONLY writer of
 * manual receipt evidence, which alone may back a restock. `rma_generated` -> `package_received` with a fresh receipt;
 * `package_received`/`inspection_completed` with a legacy or missing receipt are re-attested in place (no transition);
 * identical manual facts replay without rewriting (checked BEFORE a stale `expectedVersion` is refused), a changed note
 * conflicts. The actor is the authenticated principal, the time is the clock — neither comes from the request body.
 */
export class MarkReturnReceived implements UseCase<
  MarkReceivedInput,
  MarkReceivedOutput,
  DomainError
> {
  private readonly deps: ReturnLifecycleDeps;

  constructor(deps: ReturnLifecycleDeps) {
    this.deps = deps;
  }

  execute(input: MarkReceivedInput): Promise<Result<MarkReceivedOutput, DomainError>> {
    const actor = requireActorId(input.actorId);
    if (!actor.ok) return Promise.resolve(err(actor.error));
    return withTransactionRetry(5, () =>
      this.deps.unitOfWork.run<Result<MarkReceivedOutput, DomainError>>(
        input.tenantId,
        async (tx) => {
          const returnRequest = await this.deps.returns.findById(
            input.returnId,
            input.tenantId,
            tx,
          );
          if (returnRequest === null) return err(new NotFoundError("Return request not found"));

          const replayed = {
            returnId: returnRequest.id.toString(),
            status: returnRequest.status.value,
            duplicate: true,
            version: returnRequest.version,
          };
          if (returnRequest.isReceiptReplay(input)) return ok(replayed);
          if (
            input.expectedVersion !== undefined &&
            input.expectedVersion !== returnRequest.version
          ) {
            return err(staleReturn(returnRequest, input.expectedVersion));
          }

          let outcome;
          try {
            outcome = returnRequest.markReceived(
              { actorId: actor.value, ...(input.note === undefined ? {} : { note: input.note }) },
              this.deps.idGenerator.generate(),
              this.deps.clock.now(),
            );
          } catch (error) {
            if (isDomainError(error)) return err(error);
            throw error;
          }
          if (outcome === "replayed") return ok(replayed);

          await this.deps.returns.save(returnRequest, input.tenantId, tx);
          // a re-attestation changes no status: only a real transition is announced
          if (outcome === "recorded")
            await notifyBestEffort(this.deps, returnRequest, input.tenantId);
          return ok({
            returnId: returnRequest.id.toString(),
            status: returnRequest.status.value,
            duplicate: false,
            version: returnRequest.version + 1,
          });
        },
      ),
    );
  }
}
