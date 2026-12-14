import type { UseCase } from "@platform/application";
import { ok, type Result } from "@platform/types";
import type { DomainError } from "@platform/utils";
import type { FulfillmentOrder } from "../domain/fulfillment-order";
import type { FulfillmentOrderRepository } from "../domain/fulfillment-order-repository";

export interface GetAllFulfillmentsByOrdersInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly orderRefs: readonly string[];
}

export interface GetAllFulfillmentsByOrdersDeps {
  readonly fulfillmentOrders: FulfillmentOrderRepository;
}

/**
 * Wave 3b-1b-2 — EVERY fulfilment of each order of a page (or a Home chunk) in ONE repository read, grouped
 * per order, oldest first. The quantity accounting needs all of them: the newest-only
 * {@link GetFulfillmentsByOrders} silently loses every older fulfilment of a partially fulfilled order.
 * Orders without a fulfilment are absent from the answer; a failed read rejects (never an empty map).
 * The aggregates carry no attempt log (the accounting reads none).
 */
export class GetAllFulfillmentsByOrders implements UseCase<
  GetAllFulfillmentsByOrdersInput,
  ReadonlyMap<string, readonly FulfillmentOrder[]>,
  DomainError
> {
  private readonly deps: GetAllFulfillmentsByOrdersDeps;

  constructor(deps: GetAllFulfillmentsByOrdersDeps) {
    this.deps = deps;
  }

  async execute(
    input: GetAllFulfillmentsByOrdersInput,
  ): Promise<Result<ReadonlyMap<string, readonly FulfillmentOrder[]>, DomainError>> {
    return ok(
      await this.deps.fulfillmentOrders.findAllByOrderRefs(input.orderRefs, input.tenantId),
    );
  }
}
