import type { UseCase } from "@platform/application";
import { ok, type Result } from "@platform/types";
import type { DomainError } from "@platform/utils";
import type { FulfillmentOrder } from "../domain/fulfillment-order";
import type { FulfillmentOrderRepository } from "../domain/fulfillment-order-repository";

export interface ListFulfillmentsByOrderInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly orderRef: string;
}

export interface ListFulfillmentsByOrderDeps {
  readonly fulfillmentOrders: FulfillmentOrderRepository;
}

/** Reads EVERY fulfilment of an order in this tenant, oldest first (not just the current one). */
export class ListFulfillmentsByOrder implements UseCase<
  ListFulfillmentsByOrderInput,
  readonly FulfillmentOrder[],
  DomainError
> {
  private readonly deps: ListFulfillmentsByOrderDeps;

  constructor(deps: ListFulfillmentsByOrderDeps) {
    this.deps = deps;
  }

  async execute(
    input: ListFulfillmentsByOrderInput,
  ): Promise<Result<readonly FulfillmentOrder[], DomainError>> {
    return ok(await this.deps.fulfillmentOrders.findAllByOrderRef(input.orderRef, input.tenantId));
  }
}
