import type { UseCase } from "@platform/application";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, NotFoundError } from "@platform/utils";
import type { FulfillmentOrder } from "../domain/fulfillment-order";
import type { FulfillmentOrderRepository } from "../domain/fulfillment-order-repository";

export interface GetFulfillmentByIdInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly fulfillmentOrderId: string;
}

export interface GetFulfillmentByIdDeps {
  readonly fulfillmentOrders: FulfillmentOrderRepository;
}

/**
 * Reads ONE fulfilment by id, tenant-scoped: another tenant's id answers 404 exactly like an unknown
 * one. The admin routes use it to learn the PERSISTED order reference before any order/refund check.
 */
export class GetFulfillmentById implements UseCase<
  GetFulfillmentByIdInput,
  FulfillmentOrder,
  DomainError
> {
  private readonly deps: GetFulfillmentByIdDeps;

  constructor(deps: GetFulfillmentByIdDeps) {
    this.deps = deps;
  }

  async execute(input: GetFulfillmentByIdInput): Promise<Result<FulfillmentOrder, DomainError>> {
    const fulfillmentOrder = await this.deps.fulfillmentOrders.findById(
      input.fulfillmentOrderId,
      input.tenantId,
    );
    if (fulfillmentOrder === null) {
      return err(new NotFoundError("Fulfillment order not found"));
    }
    return ok(fulfillmentOrder);
  }
}
