import type { UseCase } from "@platform/application";
import type { Clock, IdGenerator } from "@platform/contracts";
import { isDomainError } from "@platform/domain";
import type { TransactionalUnitOfWork } from "@platform/repository";
import { err, ok, type Result } from "@platform/types";
import { type DomainError, NotFoundError } from "@platform/utils";
import type { FulfillmentOrder } from "../domain/fulfillment-order";
import type { FulfillmentOrderRepository } from "../domain/fulfillment-order-repository";
import type { FulfillmentStatusValue } from "../domain/value-objects/fulfillment-status";
import type { FulfillmentOrderStatusOutput } from "./create-fulfillment.use-case";
import { FulfillmentRefusalError } from "../domain/errors";
import { withConcurrencyRetry } from "./concurrency-retry";
import { lockedFindById } from "./order-stock-lock";
import type { NotificationPort, OrdersPort, OrderStockGatePort } from "./ports";

const MAX_CONCURRENCY_RETRIES = 5;

export interface FulfillmentOrderIdInput {
  /** ADR-0014 (WP-10, T10.3): per-call tenant scope. */
  readonly tenantId: string;
  readonly fulfillmentOrderId: string;
}

export interface AdvanceFulfillmentInput extends FulfillmentOrderIdInput {
  readonly toStatus: FulfillmentStatusValue;
}

export interface FulfillmentLifecycleDeps {
  readonly fulfillmentOrders: FulfillmentOrderRepository;
  readonly unitOfWork: TransactionalUnitOfWork<unknown>;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  readonly ordersPort?: OrdersPort;
  readonly notifications?: NotificationPort;
  /**
   * Wave 3b-1b (S4): the Orders row lock every dispatch-persisting transaction takes first.
   * REQUIRED on purpose — no composition may run a dispatch path unlocked.
   */
  readonly orderStockGate: OrderStockGatePort;
}

export async function notifyBestEffort(
  deps: FulfillmentLifecycleDeps,
  fulfillmentOrder: FulfillmentOrder,
  tenantId: string,
): Promise<void> {
  const carrier = fulfillmentOrder.carrierReference?.carrier ?? fulfillmentOrder.manualCarrierName;
  try {
    await deps.ordersPort?.reportFulfillmentOutcome(
      fulfillmentOrder.orderRef,
      fulfillmentOrder.status.value,
      tenantId,
    );
    await deps.notifications?.notify(
      fulfillmentOrder.orderRef,
      fulfillmentOrder.status.value,
      tenantId,
      {
        fulfillmentOrderId: fulfillmentOrder.id.toString(),
        // THIS fulfilment's own items (immutable once created), so the mail never describes the whole order.
        items: fulfillmentOrder.items.map((item) => ({
          productRef: item.productRef.value,
          quantity: item.quantity,
          ...(item.orderItemRef === undefined ? {} : { orderItemRef: item.orderItemRef }),
          ...(item.variantRef === undefined ? {} : { variantRef: item.variantRef }),
        })),
        ...(fulfillmentOrder.trackingNumber === undefined
          ? {}
          : { trackingNumber: fulfillmentOrder.trackingNumber.value }),
        // The carrier's own name wins; a manual hand-off carries the merchant's typed name. Nothing is invented.
        ...(carrier === undefined ? {} : { carrier }),
        ...(fulfillmentOrder.trackingUrl === undefined
          ? {}
          : { trackingUrl: fulfillmentOrder.trackingUrl }),
      },
    );
  } catch {
    // Best-effort: a reference-only notification failure never fails the transition's own result.
  }
}

/** Generic validated transition — moves a fulfillment order to any status its current status's transition table allows, then fans out Orders/Notifications best-effort. */
export class AdvanceFulfillment implements UseCase<
  AdvanceFulfillmentInput,
  FulfillmentOrderStatusOutput,
  DomainError
> {
  private readonly deps: FulfillmentLifecycleDeps;

  constructor(deps: FulfillmentLifecycleDeps) {
    this.deps = deps;
  }

  async execute(
    input: AdvanceFulfillmentInput,
  ): Promise<Result<FulfillmentOrderStatusOutput, DomainError>> {
    // The customer mail goes out AFTER the transaction commits, outside the Orders lock (amendment
    // #24): a rolled-back attempt notifies nothing, and a notifier that touches Orders cannot self-block.
    let toNotify: FulfillmentOrder | null = null;
    const attempt = (): Promise<Result<FulfillmentOrderStatusOutput, DomainError>> =>
      this.deps.unitOfWork.run<Result<FulfillmentOrderStatusOutput, DomainError>>(async (tx) => {
        toNotify = null;
        // A dispatch persists the marker that makes Inventory commit the stock, so it serialises with
        // an Orders cancellation on the order row (scope → peek → lock → re-read). Every other
        // transition keeps its single read.
        const fulfillmentOrder =
          input.toStatus === "shipment_dispatched"
            ? (await lockedFindById(this.deps, tx, input.fulfillmentOrderId, input.tenantId)).order
            : await this.deps.fulfillmentOrders.findById(
                input.fulfillmentOrderId,
                input.tenantId,
                tx,
              );
        if (fulfillmentOrder === null) {
          return err(new NotFoundError("Fulfillment order not found"));
        }

        // Backstops (C7 #2/#3): the generic call must not reach a dispatch or a carrier-managed state
        // that has its own guarded entry — the manual hand-off goes through `MarkFulfillmentShipped`
        // (order-open + refund checks, the Orders lock), a label through the carrier attach.
        if (
          fulfillmentOrder.status.value === "packing_completed" &&
          input.toStatus === "shipment_dispatched"
        ) {
          return err(
            new FulfillmentRefusalError(
              "FULFILLMENT_NOT_SHIPPABLE",
              "Use mark-shipped for this transition",
            ),
          );
        }
        if (input.toStatus === "shipment_created" || input.toStatus === "tracking_assigned") {
          return err(
            new FulfillmentRefusalError(
              "FULFILLMENT_NOT_SHIPPABLE",
              "A carrier shipment is created by attaching a carrier label, not by a status change",
            ),
          );
        }

        try {
          fulfillmentOrder.transition(
            input.toStatus,
            this.deps.idGenerator.generate(),
            this.deps.clock.now(),
          );
        } catch (error) {
          if (isDomainError(error)) return err(error);
          throw error;
        }

        await this.deps.fulfillmentOrders.save(fulfillmentOrder, input.tenantId, tx);
        toNotify = fulfillmentOrder;
        return ok({
          fulfillmentOrderId: fulfillmentOrder.id.toString(),
          status: fulfillmentOrder.status.value,
        });
      });
    // Lock timeout / deadlock / CAS conflict: repeat the WHOLE attempt on a fresh transaction.
    const result =
      input.toStatus === "shipment_dispatched"
        ? await withConcurrencyRetry(MAX_CONCURRENCY_RETRIES, attempt)
        : await attempt();
    if (toNotify !== null) await notifyBestEffort(this.deps, toNotify, input.tenantId);
    return result;
  }
}
