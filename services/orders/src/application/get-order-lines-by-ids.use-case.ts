import type { UseCase } from "@platform/application";
import { ok, type Result } from "@platform/types";
import type { DomainError } from "@platform/utils";
import type { OrderLineSummary, OrderLinesQuery } from "../domain/order-repository";

export interface GetOrderLinesByIdsInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly orderIds: readonly string[];
}

export interface GetOrderLinesByIdsDeps {
  readonly orders: OrderLinesQuery;
}

/**
 * The lines (`orderItemRef`, product, variant, quantity) of a whole chunk of orders in ONE read —
 * Home's fulfilment count needs them without a per-order `getOrder`. Orders of another tenant, or
 * that do not exist, are absent from the answer; a failed read rejects (never an empty map).
 */
export class GetOrderLinesByIds implements UseCase<
  GetOrderLinesByIdsInput,
  ReadonlyMap<string, readonly OrderLineSummary[]>,
  DomainError
> {
  private readonly deps: GetOrderLinesByIdsDeps;

  constructor(deps: GetOrderLinesByIdsDeps) {
    this.deps = deps;
  }

  async execute(
    input: GetOrderLinesByIdsInput,
  ): Promise<Result<ReadonlyMap<string, readonly OrderLineSummary[]>, DomainError>> {
    return ok(await this.deps.orders.linesOfOrders(input.orderIds, input.tenantId));
  }
}
