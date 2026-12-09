import type { UseCase } from "@platform/application";
import type { IdGenerator } from "@platform/contracts";
import type { TransactionalUnitOfWork } from "@platform/repository";
import { err, ok, type Result } from "@platform/types";
import { ValidationError, type DomainError } from "@platform/utils";
import {
  isOrderRefundUuid,
  ORDER_REFUND_SOURCES,
  type OrderRefundSource,
} from "../domain/order-refund-record";
import type { OrderRefundRepository } from "../domain/order-refund-repository";
import type { OrderRepository } from "../domain/order-repository";

export interface RecordOrderRefundInput {
  readonly tenantId: string;
  readonly orderId: string;
  readonly paymentIntentId: string;
  readonly paymentRefundId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly refundedAt: Date;
  readonly source: OrderRefundSource;
}
export type RecordOrderRefundOutput =
  | { readonly recorded: true; readonly orderId: string; readonly recordId: string }
  | {
      readonly recorded: false;
      readonly reason: "duplicate" | "order_not_found" | "currency_mismatch";
    };
export interface RecordOrderRefundDeps {
  readonly orders: OrderRepository;
  readonly refunds: OrderRefundRepository;
  readonly unitOfWork: TransactionalUnitOfWork<unknown>;
  readonly idGenerator: IdGenerator;
}

export class RecordOrderRefund implements UseCase<
  RecordOrderRefundInput,
  RecordOrderRefundOutput,
  DomainError
> {
  constructor(private readonly deps: RecordOrderRefundDeps) {}

  execute(input: RecordOrderRefundInput): Promise<Result<RecordOrderRefundOutput, DomainError>> {
    return this.deps.unitOfWork.run((tx) => this.executeIn(input, tx));
  }

  async executeIn(
    input: RecordOrderRefundInput,
    tx: unknown,
  ): Promise<Result<RecordOrderRefundOutput, DomainError>> {
    if (
      !input.tenantId ||
      !input.orderId ||
      !input.paymentIntentId ||
      !input.paymentRefundId ||
      !Number.isInteger(input.amountMinor) ||
      input.amountMinor <= 0 ||
      !/^[A-Za-z]{3}$/.test(input.currency) ||
      !ORDER_REFUND_SOURCES.some((source) => source === input.source) ||
      !(input.refundedAt instanceof Date) ||
      Number.isNaN(input.refundedAt.getTime())
    ) {
      return err(
        new ValidationError("Invalid order refund", [
          { field: "refund", message: "Invalid refund data" },
        ]),
      );
    }
    if (!isOrderRefundUuid(input.orderId))
      return ok({ recorded: false, reason: "order_not_found" });
    const order = await this.deps.orders.findById(input.orderId, input.tenantId, tx);
    if (order === null) return ok({ recorded: false, reason: "order_not_found" });
    // The caller supplies the intent's orderRef as orderId. Returns may use a different intent
    // from the one linked to the order, so requiring paymentRef equality would lose valid refunds.
    if (order.currency !== input.currency)
      return ok({ recorded: false, reason: "currency_mismatch" });
    const recordId = this.deps.idGenerator.generate();
    const inserted = await this.deps.refunds.insertIfAbsent(
      {
        id: recordId,
        tenantId: input.tenantId,
        orderId: order.id.toString(),
        paymentIntentId: input.paymentIntentId,
        paymentRefundId: input.paymentRefundId,
        amountMinor: input.amountMinor,
        currency: input.currency,
        refundedAt: input.refundedAt,
        source: input.source,
      },
      input.tenantId,
      tx,
    );
    return inserted
      ? ok({ recorded: true, orderId: order.id.toString(), recordId })
      : ok({ recorded: false, reason: "duplicate" });
  }
}
