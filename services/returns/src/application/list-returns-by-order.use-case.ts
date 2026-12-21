import type { UseCase } from "@platform/application";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, NotFoundError } from "@platform/utils";
import {
  computeReturnCapacity,
  type ReturnableLine,
  type ReviewReason,
  type UnreadableReturn,
} from "../domain/return-capacity";
import type { ReturnRequest } from "../domain/return-request";
import type { ReturnRequestRepository } from "../domain/return-request-repository";
import type { ReturnOrdersPort, TenantScopedUnitOfWork } from "./ports";
import { withTransactionRetry } from "./transaction-retry";

export interface ListReturnsByOrderInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly orderRef: string;
}

export interface ReturnListResult {
  /** The canonical order id. */
  readonly orderRef: string;
  /** Every return request of the order that could be read, ascending `(createdAt, id)`. */
  readonly returns: readonly ReturnRequest[];
  /** Rows that could not be read: named by id and stored order ref only, never guessed at, never actionable. */
  readonly unreadable: readonly UnreadableReturn[];
  /** The one server-side answer to "what can still be returned" (the same rule create enforces). */
  readonly returnable: readonly ReturnableLine[];
  /** Non-null when an earlier return needs a manual review; the read itself stays 200 ("block the order, not its read"). */
  readonly blocked: {
    readonly code: "RETURN_REVIEW_REQUIRED";
    readonly reasons: readonly ReviewReason[];
  } | null;
  /** Set when a NEW create would be refused for the order's own state; reads and replays are never suppressed. */
  readonly createRefusal: "RETURN_ORDER_NOT_SHIPPED" | null;
}

export interface ListReturnsByOrderDeps {
  readonly returns: ReturnRequestRepository;
  readonly unitOfWork: TenantScopedUnitOfWork;
  readonly orders: ReturnOrdersPort;
}

/**
 * The plural read: every return of an order plus what is still returnable. An unknown/foreign/non-UUID order is
 * `NotFoundError`; an existing order with no returns is `ok` with `[]` and the full quantity returnable. Malformed
 * historical rows are surfaced (never dropped, never thrown away with the list) and block the order's capacity.
 */
export class ListReturnsByOrder implements UseCase<
  ListReturnsByOrderInput,
  ReturnListResult,
  DomainError
> {
  private readonly deps: ListReturnsByOrderDeps;

  constructor(deps: ListReturnsByOrderDeps) {
    this.deps = deps;
  }

  execute(input: ListReturnsByOrderInput): Promise<Result<ReturnListResult, DomainError>> {
    return withTransactionRetry(5, () =>
      this.deps.unitOfWork.run<Result<ReturnListResult, DomainError>>(
        input.tenantId,
        async (tx) => {
          const facts = await this.deps.orders.readInTx(input.orderRef, input.tenantId, tx);
          if (facts === null) return err(new NotFoundError("Order not found"));
          const listing = await this.deps.returns.listByOrderTolerant(
            facts.canonicalRef,
            input.tenantId,
            tx,
          );
          const capacity = computeReturnCapacity(facts, listing.returns, {
            unreadable: listing.unreadable,
          });
          const blocked = capacity.orderBlocked || capacity.lines.some((line) => line.blocked);
          return ok({
            orderRef: facts.canonicalRef,
            returns: listing.returns,
            unreadable: listing.unreadable,
            returnable: capacity.lines,
            blocked: blocked
              ? { code: "RETURN_REVIEW_REQUIRED" as const, reasons: capacity.reviewReasons }
              : null,
            createRefusal:
              facts.cancelled && !facts.hasShipmentEvidence
                ? ("RETURN_ORDER_NOT_SHIPPED" as const)
                : null,
          });
        },
      ),
    );
  }
}
