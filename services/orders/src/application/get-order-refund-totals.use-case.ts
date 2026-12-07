import type { UseCase } from "@platform/application";
import { ok, type Result } from "@platform/types";
import type { DomainError } from "@platform/utils";
import type { OrderRefundRepository } from "../domain/order-refund-repository";

export interface GetOrderRefundTotalsInput {
  readonly tenantId: string;
  readonly orderIds: readonly string[];
}

export class GetOrderRefundTotals implements UseCase<
  GetOrderRefundTotalsInput,
  ReadonlyMap<string, number>,
  DomainError
> {
  constructor(private readonly deps: { readonly refunds: OrderRefundRepository }) {}

  async execute(
    input: GetOrderRefundTotalsInput,
  ): Promise<Result<ReadonlyMap<string, number>, DomainError>> {
    return ok(await this.deps.refunds.sumCompletedByOrders(input.tenantId, input.orderIds));
  }
}
