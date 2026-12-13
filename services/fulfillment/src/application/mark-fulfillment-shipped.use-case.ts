import type { UseCase } from "@platform/application";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, NotFoundError } from "@platform/utils";
import { isDomainError } from "@platform/domain";
import { FulfillmentRefusalError } from "../domain/errors";
import type { FulfillmentOrder } from "../domain/fulfillment-order";
import { MANUAL_DISPATCH_START_STATUSES } from "../domain/value-objects/fulfillment-status";
import { validateManualDispatch } from "../domain/value-objects/manual-dispatch";
import { withConcurrencyRetry } from "./concurrency-retry";
import type { FulfillmentOrderStatusOutput } from "./create-fulfillment.use-case";
import {
  type FulfillmentLifecycleDeps,
  type FulfillmentOrderIdInput,
  notifyBestEffort,
} from "./fulfillment-lifecycle.use-cases";
import { lockedFindById } from "./order-stock-lock";

const MAX_CONCURRENCY_RETRIES = 5;

export interface MarkFulfillmentShippedInput extends FulfillmentOrderIdInput {
  /** All three are optional merchant text; nothing is ever generated for a missing one. */
  readonly carrierName?: string | undefined;
  readonly trackingNumber?: string | undefined;
  readonly trackingUrl?: string | undefined;
}

const MANUAL_START: ReadonlySet<string> = new Set(MANUAL_DISPATCH_START_STATUSES);
const POST_DISPATCH: ReadonlySet<string> = new Set([
  "shipment_dispatched",
  "in_transit",
  "out_for_delivery",
  "delivered",
  "delivery_failed",
  "returned",
]);

/**
 * The refusal a fulfilment's CURRENT status earns for a manual hand-off, or `null` when it may proceed
 * (the seven statuses before a label). Never answers "already shipped" for something that never shipped.
 */
export function manualDispatchRefusal(order: FulfillmentOrder): FulfillmentRefusalError | null {
  const status = order.status.value;
  if (MANUAL_START.has(status)) return null;
  if (status === "shipment_created" || status === "tracking_assigned") {
    return new FulfillmentRefusalError(
      "CARRIER_MANAGED",
      "This fulfilment is handled by a carrier",
    );
  }
  if (POST_DISPATCH.has(status)) {
    return new FulfillmentRefusalError(
      "ALREADY_SHIPPED",
      "This fulfilment has already been shipped",
    );
  }
  if (
    status === "closed" &&
    (order.dispatchedAt !== undefined ||
      order.deliveredAt !== undefined ||
      order.trackingNumber !== undefined)
  ) {
    return new FulfillmentRefusalError(
      "ALREADY_SHIPPED",
      "This fulfilment has already been shipped",
    );
  }
  return new FulfillmentRefusalError(
    "FULFILLMENT_NOT_SHIPPABLE",
    "This fulfilment can no longer be shipped",
  );
}

/**
 * "Mark as shipped": the merchant hands the parcel over by hand. Honest by construction — no carrier is
 * called and no label, tracking number or carrier id is invented; only what the merchant typed is kept.
 *
 * Under ONE transaction and the Orders row lock (S4): scope → peek (for the PERSISTED order ref) → lock →
 * re-read, then the authoritative checks: the order must exist and be open (`ORDER_NOT_OPEN`), then the
 * fulfilment's status is re-checked on the re-read so a carrier attach that won the race is never
 * overwritten (`CARRIER_MANAGED` / `ALREADY_SHIPPED`). Input is validated before anything is read.
 *
 * The customer mail goes out AFTER the transaction commits (amendment #24), best-effort; a refusal, a
 * rollback or a replay sends none. A lock timeout / deadlock / CAS conflict repeats the whole attempt on a
 * fresh transaction.
 */
export class MarkFulfillmentShipped implements UseCase<
  MarkFulfillmentShippedInput,
  FulfillmentOrderStatusOutput,
  DomainError
> {
  private readonly deps: FulfillmentLifecycleDeps;

  constructor(deps: FulfillmentLifecycleDeps) {
    this.deps = deps;
  }

  async execute(
    input: MarkFulfillmentShippedInput,
  ): Promise<Result<FulfillmentOrderStatusOutput, DomainError>> {
    const meta = validateManualDispatch(input);
    if (!meta.ok) return err(meta.error);

    let toNotify: FulfillmentOrder | null = null;
    const result = await withConcurrencyRetry(MAX_CONCURRENCY_RETRIES, () =>
      this.deps.unitOfWork.run<Result<FulfillmentOrderStatusOutput, DomainError>>(async (tx) => {
        toNotify = null;
        const { order, lock } = await lockedFindById(
          this.deps,
          tx,
          input.fulfillmentOrderId,
          input.tenantId,
        );
        if (order === null || lock === null) {
          return err(new NotFoundError("Fulfillment order not found"));
        }
        if (!lock.exists) {
          return err(new FulfillmentRefusalError("ORDER_NOT_OPEN", "The order was not found"));
        }
        if (!lock.open) {
          return err(
            new FulfillmentRefusalError(
              "ORDER_NOT_OPEN",
              "A cancelled or closed order cannot be marked as shipped",
            ),
          );
        }
        const refusal = manualDispatchRefusal(order);
        if (refusal !== null) return err(refusal);

        try {
          order.dispatchManually(
            meta.value,
            () => this.deps.idGenerator.generate(),
            this.deps.clock.now(),
          );
        } catch (error) {
          if (isDomainError(error)) return err(error);
          throw error;
        }
        await this.deps.fulfillmentOrders.save(order, input.tenantId, tx);
        toNotify = order;
        return ok({
          fulfillmentOrderId: order.id.toString(),
          status: order.status.value,
        });
      }),
    );
    if (toNotify !== null) await notifyBestEffort(this.deps, toNotify, input.tenantId);
    return result;
  }
}
