import type { FulfillmentController } from "@platform/fulfillment";
import type { FulfillmentCancelPort } from "@platform/orders";
import { type Logger, logger as defaultLogger } from "@platform/utils";

/**
 * The fulfillment-order statuses Fulfillment's own transition table lets be cancelled
 * (`created`, `confirmed`, `failed`). Anything further along is a fulfillment already being worked.
 */
const CANCELLABLE: ReadonlySet<string> = new Set(["created", "confirmed", "failed"]);
/** Statuses where there is nothing left to cancel; not worth a warning. */
const SETTLED: ReadonlySet<string> = new Set(["cancelled", "closed", "delivered", "returned"]);

/** What this adapter reads of a fulfillment order (the entity: its status is a value object). */
interface FulfillmentOrderView {
  readonly id: { toString(): string };
  readonly status: { readonly value: string };
}

/**
 * Real `FulfillmentCancelPort` (G-130): when an order is cancelled, EVERY open fulfillment order of it is
 * cancelled too, so nobody picks, packs or ships a cancelled order — with partial fulfilment an order can
 * hold several (two created partials, a dispatched one and a created remainder, …), and cancelling only the
 * newest would leave an older one looking actionable.
 *
 * It uses what Fulfillment already has — `listByOrder` (every fulfillment of the order, oldest first) and the
 * generic validated `AdvanceFulfillment` transition to `cancelled`; no new Fulfillment use case and no new
 * transition edge. Fulfillment's table only allows that from `created`, `confirmed` and `failed`: each such
 * fulfillment is cancelled (releasing its allocation); one that is already being picked, packed or shipped —
 * dispatched work above all — is left alone, keeps its allocation, and a warning (order id only) says so
 * (G-131). The stock side is a separate mechanism (`order-stock-cleanup`) and is unchanged.
 *
 * Best-effort, never throws, and each fulfillment is attempted on its own (a refusal or a throw for one never
 * suppresses the next). A failed READ of the list is logged as "unavailable" — it is NOT "nothing to cancel".
 * Problems are logged with ids only — no name, phone, email or the other context's message.
 */
export class OrdersFulfillmentCancelAdapter implements FulfillmentCancelPort {
  private readonly fulfillment: Pick<FulfillmentController, "listByOrder" | "advance">;
  private readonly logger: Logger;

  constructor(
    fulfillment: Pick<FulfillmentController, "listByOrder" | "advance">,
    logger: Logger = defaultLogger,
  ) {
    this.fulfillment = fulfillment;
    this.logger = logger;
  }

  async cancelOpenFulfillment(orderId: string, tenantId: string): Promise<void> {
    let all: readonly FulfillmentOrderView[];
    try {
      const found = await this.fulfillment.listByOrder({ tenantId, orderRef: orderId });
      if (found.status !== 200) {
        this.logger.warn(
          "OrdersFulfillmentCancelAdapter: the order's fulfillments are unavailable; none were cancelled",
          { orderId, status: found.status },
        );
        return;
      }
      all = found.body as readonly FulfillmentOrderView[];
    } catch {
      this.logger.warn(
        "OrdersFulfillmentCancelAdapter: the order's fulfillments are unavailable; none were cancelled",
        { orderId },
      );
      return;
    }

    for (const fulfillmentOrder of all) {
      try {
        await this.cancelOne(orderId, tenantId, fulfillmentOrder);
      } catch {
        this.logger.warn("OrdersFulfillmentCancelAdapter: cancelling the fulfillment failed", {
          orderId,
        });
      }
    }
  }

  private async cancelOne(
    orderId: string,
    tenantId: string,
    fulfillmentOrder: FulfillmentOrderView,
  ): Promise<void> {
    const status = fulfillmentOrder.status.value;
    if (!CANCELLABLE.has(status)) {
      if (!SETTLED.has(status)) {
        this.logger.warn(
          "OrdersFulfillmentCancelAdapter: the fulfillment is already in progress and was not cancelled (G-131)",
          { orderId, status },
        );
      }
      return;
    }
    const cancelled = await this.fulfillment.advance({
      tenantId,
      fulfillmentOrderId: fulfillmentOrder.id.toString(),
      toStatus: "cancelled",
    });
    if (cancelled.status !== 200) {
      this.logger.warn("OrdersFulfillmentCancelAdapter: Fulfillment refused to cancel", {
        orderId,
        status: cancelled.status,
      });
    }
  }
}
