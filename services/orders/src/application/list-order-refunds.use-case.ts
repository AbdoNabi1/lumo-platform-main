import type { UseCase } from "@platform/application";
import { ok, type Result } from "@platform/types";
import type { DomainError } from "@platform/utils";
import type { OrderRefundRecord } from "../domain/order-refund-record";
import type { OrderRefundRepository } from "../domain/order-refund-repository";

export interface ListOrderRefundsInput {
  readonly tenantId: string;
  readonly orderId: string;
}

export class ListOrderRefunds implements UseCase<
  ListOrderRefundsInput,
  readonly OrderRefundRecord[],
  DomainError
> {
  constructor(private readonly deps: { readonly refunds: OrderRefundRepository }) {}

  async execute(
    input: ListOrderRefundsInput,
  ): Promise<Result<readonly OrderRefundRecord[], DomainError>> {
    return ok(await this.deps.refunds.listByOrder(input.tenantId, input.orderId));
  }
}
