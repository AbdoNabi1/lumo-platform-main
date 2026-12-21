import type { UseCase } from "@platform/application";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, NotFoundError } from "@platform/utils";
import type { ReturnRequest } from "../domain/return-request";
import type { ReturnRequestRepository } from "../domain/return-request-repository";
import type { ReturnOrdersPort, TenantScopedUnitOfWork } from "./ports";
import { withTransactionRetry } from "./transaction-retry";

export interface GetReturnByOrderInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly orderRef: string;
}

export interface GetReturnByOrderDeps {
  readonly returnRequests: ReturnRequestRepository;
  readonly unitOfWork: TenantScopedUnitOfWork;
  readonly orders: ReturnOrdersPort;
}

/**
 * Reads the NEWEST return request opened for a given order (Phase A.30 admin Order Detail panel; the singular read is
 * kept for older clients — the plural list is the complete answer). An unknown/foreign/non-UUID order and an order
 * with no return are both `NotFoundError`; the repository read is alias-aware (historical spellings of the order id).
 */
export class GetReturnByOrder implements UseCase<
  GetReturnByOrderInput,
  ReturnRequest,
  DomainError
> {
  private readonly deps: GetReturnByOrderDeps;

  constructor(deps: GetReturnByOrderDeps) {
    this.deps = deps;
  }

  execute(input: GetReturnByOrderInput): Promise<Result<ReturnRequest, DomainError>> {
    return withTransactionRetry(5, () =>
      this.deps.unitOfWork.run<Result<ReturnRequest, DomainError>>(input.tenantId, async (tx) => {
        const facts = await this.deps.orders.readInTx(input.orderRef, input.tenantId, tx);
        if (facts === null) return err(new NotFoundError("Order not found"));
        const returnRequest = await this.deps.returnRequests.findByOrderRef(
          facts.canonicalRef,
          input.tenantId,
          tx,
        );
        if (returnRequest === null) {
          return err(new NotFoundError("No return request found for this order"));
        }
        return ok(returnRequest);
      }),
    );
  }
}
