import type { UseCase } from "@platform/application";
import type { Clock, IdGenerator } from "@platform/contracts";
import { Guard, ProductRef, UniqueEntityId } from "@platform/domain";
import type { TransactionalUnitOfWork } from "@platform/repository";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, ValidationError } from "@platform/utils";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import type { FulfillmentOrderRepository } from "../domain/fulfillment-order-repository";
import { FulfillmentItem } from "../domain/value-objects/fulfillment-item";
import type { OrderLineFact, OrderLinesPort } from "./ports";

export interface CreateFulfillmentItemInput {
  readonly productRef: string;
  readonly quantity: number;
  /** The order line this item ships. Optional: old clients omit it (then nothing is validated or filled). */
  readonly orderItemRef?: string;
  /** The stock variant of that line. Optional; filled from the order line when it is known there. */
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
  /** Authority for the refs an item carries; consulted only when at least one item carries a ref. */
  readonly orderLines: OrderLinesPort;
}

type FieldError = { readonly field: string; readonly message: string };

interface ResolvedRefs {
  readonly orderItemRef?: string;
  readonly variantRef?: string;
}

/**
 * Checks one item's refs against the order's authoritative lines (R4). Unknown / other-tenant /
 * mismatching lines all answer the same field errors, so existence is never leaked.
 */
function resolveRefs(
  index: number,
  item: CreateFulfillmentItemInput,
  lines: readonly OrderLineFact[] | null,
  errors: FieldError[],
): ResolvedRefs {
  const orderItemRef = item.orderItemRef?.trim() ? item.orderItemRef.trim() : undefined;
  const variantRef = item.variantRef?.trim() ? item.variantRef.trim() : undefined;
  if (orderItemRef === undefined && variantRef === undefined) return {};
  const prefix = `items[${index}]`;

  if (orderItemRef !== undefined) {
    const line = lines?.find((candidate) => candidate.orderItemRef === orderItemRef);
    if (line === undefined) {
      errors.push({
        field: `${prefix}.orderItemRef`,
        message: "does not match a line of this order",
      });
      return {};
    }
    if (line.productRef !== item.productRef) {
      errors.push({
        field: `${prefix}.productRef`,
        message: "does not match the product of this order line",
      });
      return {};
    }
    if (variantRef !== undefined && variantRef !== line.variantRef) {
      errors.push({
        field: `${prefix}.variantRef`,
        message: "does not match the variant of this order line",
      });
      return {};
    }
    const resolvedVariant = variantRef ?? line.variantRef ?? undefined;
    return {
      orderItemRef,
      ...(resolvedVariant === undefined ? {} : { variantRef: resolvedVariant }),
    };
  }

  // Variant only: the order must hold exactly one line with that (product, variant).
  const candidates = (lines ?? []).filter(
    (candidate) => candidate.productRef === item.productRef && candidate.variantRef === variantRef,
  );
  const [only, ...others] = candidates;
  if (only === undefined || others.length > 0) {
    errors.push({
      field: `${prefix}.variantRef`,
      message:
        only === undefined
          ? "does not match a line of this order"
          : "matches more than one line of this order; send orderItemRef",
    });
    return {};
  }
  return { orderItemRef: only.orderItemRef, ...(variantRef === undefined ? {} : { variantRef }) };
}

/** Opens a fulfillment order for an order's items — the entry point into the Sprint 4.9 lifecycle. */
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
    const orderRef = Guard.againstEmpty(input.orderRef, "orderRef");
    if (!orderRef.ok) return err(orderRef.error);
    if (input.items.length === 0) {
      return err(
        new ValidationError("Invalid fulfillment order", [
          { field: "items", message: "must not be empty" },
        ]),
      );
    }

    // Only an item that carries a ref consults Orders — old clients never touch the port. A port
    // throw (facts unavailable) propagates: nothing is written and the route answers 500.
    const carriesRef = input.items.some(
      (item) => item.orderItemRef?.trim() || item.variantRef?.trim(),
    );
    const lines = carriesRef
      ? await this.deps.orderLines.linesOf(input.orderRef, input.tenantId)
      : null;
    const refErrors: FieldError[] = [];
    const resolved = input.items.map((item, index) =>
      carriesRef ? resolveRefs(index, item, lines, refErrors) : {},
    );
    if (refErrors.length > 0) {
      return err(new ValidationError("Invalid fulfillment order", refErrors));
    }

    const items: FulfillmentItem[] = [];
    for (const [index, itemInput] of input.items.entries()) {
      const productRef = ProductRef.create(itemInput.productRef);
      if (!productRef.ok) return err(productRef.error);
      const item = FulfillmentItem.create(productRef.value, itemInput.quantity, resolved[index]);
      if (!item.ok) return err(item.error);
      items.push(item.value);
    }

    return this.deps.unitOfWork.run<Result<FulfillmentOrderStatusOutput, DomainError>>(
      async (tx) => {
        const id = UniqueEntityId.from(this.deps.idGenerator.generate());
        const fulfillmentOrder = FulfillmentOrder.create(id, input.orderRef, items);
        await this.deps.fulfillmentOrders.save(fulfillmentOrder, input.tenantId, tx);
        return ok({ fulfillmentOrderId: id.toString(), status: fulfillmentOrder.status.value });
      },
    );
  }
}
