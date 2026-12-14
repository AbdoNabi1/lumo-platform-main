import type { UseCase } from "@platform/application";
import type { Clock, IdGenerator } from "@platform/contracts";
import { Guard, ProductRef, UniqueEntityId } from "@platform/domain";
import type { TransactionalUnitOfWork } from "@platform/repository";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, NotFoundError, ValidationError } from "@platform/utils";
import { FulfillmentRefusalError } from "../domain/errors";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import type { FulfillmentOrderRepository } from "../domain/fulfillment-order-repository";
import {
  canonicaliseRequest,
  checkAllocation,
  computeOrderQuantities,
  quantityFulfilmentOf,
} from "../domain/fulfillment-quantities";
import { FulfillmentItem } from "../domain/value-objects/fulfillment-item";
import { withConcurrencyRetry } from "./concurrency-retry";
import type { OrderLinesPort, OrderStockGatePort } from "./ports";

/** Same bound as the other lock-taking use cases (`mark-fulfillment-shipped.use-case.ts`). */
const MAX_CONCURRENCY_RETRIES = 5;

export interface CreateFulfillmentItemInput {
  readonly productRef: string;
  readonly quantity: number;
  /** The order line this item ships. Optional: an old client omits it and the line is resolved. */
  readonly orderItemRef?: string;
  /** The stock variant of that line. Optional; the order's own variant is what gets persisted. */
  readonly variantRef?: string;
}

export interface CreateFulfillmentInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly orderRef: string;
  readonly items: readonly CreateFulfillmentItemInput[];
}

export interface FulfillmentOrderStatusOutput {
  readonly fulfillmentOrderId: string;
  readonly status: string;
}

export interface CreateFulfillmentDeps {
  readonly fulfillmentOrders: FulfillmentOrderRepository;
  readonly unitOfWork: TransactionalUnitOfWork<unknown>;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /** Transaction-aware authority for the order's lines (read inside the locked transaction). */
  readonly orderLines: OrderLinesPort;
  /** REQUIRED: no composition may run creation unlocked (same rule as the lifecycle deps). */
  readonly orderStockGate: OrderStockGatePort;
  /** `PARTIAL_FULFILLMENT_ENABLED`, read once at boot. False = a SECOND consuming fulfilment is refused. */
  readonly partialFulfillmentEnabled: boolean;
}

/**
 * Opens a fulfilment for (part of) an order — the entry point into the Sprint 4.9 lifecycle.
 *
 * ONE unit of work under the Orders row lock: scope → lock → (exists, open) → the order's lines and
 * EVERY fulfilment of it read in this same transaction → canonicalise the request (every item is
 * resolved against the tenant order, even without refs; duplicate entries of a line are summed) →
 * capacity / legacy / flag checks on the shared accounting → persist + outbox, all before the lock is
 * released. Two creates of the last units therefore serialise: one succeeds, the other is refused
 * `OVER_FULFILLMENT`. A lock timeout / deadlock / CAS conflict repeats the WHOLE attempt on a fresh
 * transaction; no remaining value is ever cached across attempts. Result-channel refusals are returned,
 * never thrown, so they are never retried.
 */
export class CreateFulfillment implements UseCase<
  CreateFulfillmentInput,
  FulfillmentOrderStatusOutput,
  DomainError
> {
  private readonly deps: CreateFulfillmentDeps;

  constructor(deps: CreateFulfillmentDeps) {
    this.deps = deps;
  }

  async execute(
    input: CreateFulfillmentInput,
  ): Promise<Result<FulfillmentOrderStatusOutput, DomainError>> {
    // Pure validation first: nothing below this block touches a store.
    const orderRef = Guard.againstEmpty(input.orderRef, "orderRef");
    if (!orderRef.ok) return err(orderRef.error);
    if (input.items.length === 0) {
      return err(
        new ValidationError("Invalid fulfillment order", [
          { field: "items", message: "must not be empty" },
        ]),
      );
    }
    for (const itemInput of input.items) {
      const productRef = ProductRef.create(itemInput.productRef);
      if (!productRef.ok) return err(productRef.error);
      const item = FulfillmentItem.create(productRef.value, itemInput.quantity, {
        orderItemRef: itemInput.orderItemRef,
        variantRef: itemInput.variantRef,
      });
      if (!item.ok) return err(item.error);
    }

    return withConcurrencyRetry(MAX_CONCURRENCY_RETRIES, () =>
      this.deps.unitOfWork.run<Result<FulfillmentOrderStatusOutput, DomainError>>((tx) =>
        this.attempt(input, tx),
      ),
    );
  }

  private async attempt(
    input: CreateFulfillmentInput,
    tx: unknown,
  ): Promise<Result<FulfillmentOrderStatusOutput, DomainError>> {
    const { orderStockGate, orderLines, fulfillmentOrders } = this.deps;
    const { tenantId, orderRef } = input;

    // 1-2. Tenant scope BEFORE any read, then the Orders row `FOR UPDATE`.
    await orderStockGate.scope(tenantId, tx);
    const lock = await orderStockGate.lock(orderRef, tenantId, tx);
    // 3. Missing and foreign orders answer the same non-disclosing 404.
    if (!lock.exists) return err(new NotFoundError("Order not found"));
    // 4. Openness is read under the lock, so a cancellation that won the race is seen here.
    if (!lock.open) {
      return err(
        new FulfillmentRefusalError(
          "ORDER_NOT_OPEN",
          "A cancelled or closed order cannot be fulfilled",
        ),
      );
    }

    // 5-6. Authoritative facts, read in THIS transaction (a throw rolls back and fails visibly).
    const lines = await orderLines.linesOfInTx(orderRef, tenantId, tx);
    if (lines === null) return err(new NotFoundError("Order not found"));
    const existing = await fulfillmentOrders.findAllByOrderRef(orderRef, tenantId, tx);

    // 7. Every NEW item is resolved against the order; duplicates are summed.
    const canonical = canonicaliseRequest(lines, input.items);
    if (!canonical.ok) {
      return err(new ValidationError("Invalid fulfillment order", [...canonical.errors]));
    }

    // 8. Capacity / legacy / flag, on the same accounting every reader uses.
    const accounting = computeOrderQuantities(lines, existing.map(quantityFulfilmentOf));
    const refusal = checkAllocation(accounting, canonical.lines, {
      partialEnabled: this.deps.partialFulfillmentEnabled,
    });
    if (refusal !== null) return err(new FulfillmentRefusalError(refusal.code, refusal.text));

    // 9. Persist the canonical items (the ORDER's variant, never the client's guess) + outbox.
    const items: FulfillmentItem[] = [];
    for (const line of canonical.lines) {
      const productRef = ProductRef.create(line.productRef);
      if (!productRef.ok) return err(productRef.error);
      const item = FulfillmentItem.create(productRef.value, line.quantity, {
        orderItemRef: line.orderItemRef,
        variantRef: line.variantRef ?? undefined,
      });
      if (!item.ok) return err(item.error);
      items.push(item.value);
    }
    const id = UniqueEntityId.from(this.deps.idGenerator.generate());
    const fulfillmentOrder = FulfillmentOrder.create(id, orderRef, items);
    await fulfillmentOrders.save(fulfillmentOrder, tenantId, tx);
    return ok({ fulfillmentOrderId: id.toString(), status: fulfillmentOrder.status.value });
  }
}
