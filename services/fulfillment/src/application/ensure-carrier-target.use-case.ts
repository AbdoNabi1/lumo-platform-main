import type { UseCase } from "@platform/application";
import type { Clock, IdGenerator } from "@platform/contracts";
import { Guard, ProductRef, UniqueEntityId } from "@platform/domain";
import type { TransactionalUnitOfWork } from "@platform/repository";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, NotFoundError } from "@platform/utils";
import { FulfillmentRefusalError, type FulfillmentRefusalCode } from "../domain/errors";
import { FulfillmentOrder } from "../domain/fulfillment-order";
import type { FulfillmentOrderRepository } from "../domain/fulfillment-order-repository";
import {
  carrierAvailability,
  computeOrderQuantities,
  quantityFulfilmentOf,
  wholeOrderRequest,
  type CarrierRefusalReason,
} from "../domain/fulfillment-quantities";
import { FulfillmentItem } from "../domain/value-objects/fulfillment-item";
import { withConcurrencyRetry } from "./concurrency-retry";
import type { OrderLinesPort, OrderStockGatePort } from "./ports";

/** Same bound as the other lock-taking use cases (`create-fulfillment.use-case.ts`). */
const MAX_CONCURRENCY_RETRIES = 5;

export interface EnsureCarrierTargetInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly orderRef: string;
}

export interface EnsureCarrierTargetOutput {
  readonly fulfillmentOrderId: string;
  readonly status: string;
  /** An attached label's number, for the existing detach logic of the carrier ship path. */
  readonly trackingNumber?: string;
  /** True when THIS call created the full target (none existed). */
  readonly created: boolean;
}

/** `CreateFulfillmentDeps` minus the flag: this use case never creates a SECOND consuming fulfilment. */
export interface EnsureCarrierTargetDeps {
  readonly fulfillmentOrders: FulfillmentOrderRepository;
  readonly unitOfWork: TransactionalUnitOfWork<unknown>;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  readonly orderLines: OrderLinesPort;
  /** REQUIRED: the selection/creation must serialise with manual creation on the Orders row lock. */
  readonly orderStockGate: OrderStockGatePort;
}

const REFUSAL_CODE: Readonly<Record<CarrierRefusalReason, FulfillmentRefusalCode>> = {
  ORDER_NOT_OPEN: "ORDER_NOT_OPEN",
  CARRIER_PARTIAL_UNSUPPORTED: "CARRIER_PARTIAL_UNSUPPORTED",
  LEGACY_FULFILMENT_AMBIGUOUS: "LEGACY_FULFILMENT_AMBIGUOUS",
  // An order with no units has nothing a carrier could take; the carrier adapter maps this to the
  // existing "not shippable" copy.
  NOTHING_REMAINING: "FULFILLMENT_NOT_SHIPPABLE",
};

const REFUSAL_TEXT: Readonly<Record<CarrierRefusalReason, string>> = {
  ORDER_NOT_OPEN: "A cancelled or closed order cannot be shipped",
  CARRIER_PARTIAL_UNSUPPORTED:
    "A carrier ships a whole order only, and this order already has a partial or shipped fulfilment",
  LEGACY_FULFILMENT_AMBIGUOUS:
    "An earlier fulfilment of this order cannot be matched to its items; review the order first",
  NOTHING_REMAINING: "This order has no items to ship",
};

/**
 * Selects — or creates — THE whole-order fulfilment a carrier (Bosta) label may attach to, atomically
 * under the Orders row lock (the same chain as `CreateFulfillment`: scope → lock → open → lines in tx →
 * every fulfilment in tx). Replaces the old unlocked, newest-based `getByOrder` + `create`:
 *  - zero shipped units AND no consuming fulfilment ⇒ a FULL target is created in this transaction
 *    (its allocation then makes a concurrent manual partial create lose with `OVER_FULFILLMENT`);
 *  - zero shipped units AND exactly one consuming fulfilment that equals the entire order (any
 *    carrier-capable status, `failed` included) ⇒ that exact fulfilment is returned;
 *  - anything else (a shipped unit, a partial target, two or more consuming fulfilments, ambiguous
 *    legacy data, a closed order) ⇒ a refusal, with NOTHING written.
 * The transaction ends here: the carrier/provider call runs AFTER commit on the returned exact id, never
 * inside a database transaction. A partial target is never converted to a whole-order one.
 */
export class EnsureCarrierTarget implements UseCase<
  EnsureCarrierTargetInput,
  EnsureCarrierTargetOutput,
  DomainError
> {
  private readonly deps: EnsureCarrierTargetDeps;

  constructor(deps: EnsureCarrierTargetDeps) {
    this.deps = deps;
  }

  async execute(
    input: EnsureCarrierTargetInput,
  ): Promise<Result<EnsureCarrierTargetOutput, DomainError>> {
    const orderRef = Guard.againstEmpty(input.orderRef, "orderRef");
    if (!orderRef.ok) return err(orderRef.error);
    return withConcurrencyRetry(MAX_CONCURRENCY_RETRIES, () =>
      this.deps.unitOfWork.run<Result<EnsureCarrierTargetOutput, DomainError>>((tx) =>
        this.attempt(input, tx),
      ),
    );
  }

  private async attempt(
    input: EnsureCarrierTargetInput,
    tx: unknown,
  ): Promise<Result<EnsureCarrierTargetOutput, DomainError>> {
    const { orderStockGate, orderLines, fulfillmentOrders } = this.deps;
    const { tenantId, orderRef } = input;

    // 1-2. Tenant scope BEFORE any read, then the Orders row `FOR UPDATE`.
    await orderStockGate.scope(tenantId, tx);
    const lock = await orderStockGate.lock(orderRef, tenantId, tx);
    // 3. Missing and foreign orders answer the same non-disclosing 404.
    if (!lock.exists) return err(new NotFoundError("Order not found"));

    // 4-6. Lines and EVERY fulfilment, read in THIS transaction; openness as seen under the lock.
    const lines = await orderLines.linesOfInTx(orderRef, tenantId, tx);
    if (lines === null) return err(new NotFoundError("Order not found"));
    const existing = await fulfillmentOrders.findAllByOrderRef(orderRef, tenantId, tx);
    const facts = existing.map(quantityFulfilmentOf);
    const accounting = computeOrderQuantities(lines, facts);
    const verdict = carrierAvailability(accounting, lines, facts, { orderOpen: lock.open });

    if (!verdict.allowed) {
      const reason = verdict.reason ?? "CARRIER_PARTIAL_UNSUPPORTED";
      return err(new FulfillmentRefusalError(REFUSAL_CODE[reason], REFUSAL_TEXT[reason]));
    }

    if (!verdict.createsTarget) {
      const target = existing.find(
        (fulfillmentOrder) => fulfillmentOrder.id.toString() === verdict.targetFulfillmentId,
      );
      if (target === undefined) {
        // Cannot happen (the verdict was computed from `existing`): fail closed rather than guess.
        return err(
          new FulfillmentRefusalError(
            "CARRIER_PARTIAL_UNSUPPORTED",
            REFUSAL_TEXT.CARRIER_PARTIAL_UNSUPPORTED,
          ),
        );
      }
      const trackingNumber = target.trackingNumber?.value;
      return ok({
        fulfillmentOrderId: target.id.toString(),
        status: target.status.value,
        ...(trackingNumber === undefined ? {} : { trackingNumber }),
        created: false,
      });
    }

    // 7. No consuming fulfilment: create the FULL target (the ORDER's own canonical lines) + outbox.
    const items: FulfillmentItem[] = [];
    for (const line of wholeOrderRequest(lines)) {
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
    return ok({
      fulfillmentOrderId: id.toString(),
      status: fulfillmentOrder.status.value,
      created: true,
    });
  }
}
