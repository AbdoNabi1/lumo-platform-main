import type { OrderStockCleanup } from "@platform/admin";
import { setTenantScope, type TransactionClient } from "@platform/db";
import { requireEnvelopeTenant, type IntegrationEvent } from "@platform/domain-events";
import type { EventHandler } from "@platform/messaging";
import type { Logger } from "@platform/utils";

/**
 * Wave 3b-1b-1 (T3): the two worker handlers that move reserved stock when an order ships or is cancelled.
 *
 * They live in the runtime because they compose Inventory + Fulfillment + Orders (`services/*` may not import each
 * other). Both are thin on purpose: the rules live in `OrderStockCleanup` (`@platform/admin`), the ONE coordinator the
 * synchronous cancellation adapter and the reconciler share. A handler's job is the envelope — tenant, scope, id
 * validation, acknowledgement of everything that is not an effect — and handing the coordinator the caller's `tx`.
 *
 * Both implement only the ATOMIC path (`handleAtomic`): the consumer runtime runs the handler and writes the inbox
 * marker in ONE transaction, so a thrown error rolls back the stock writes, the ledger claim, any outbox rows AND the
 * marker together, and the message is retried (then dead-lettered). `PrismaUnitOfWork.run` sets no tenant, so the
 * first statement of each handler is `setTenantScope` — an RLS-enforcing role would otherwise see nothing.
 */

/** `fulfillment.order.shipment_dispatched` payload (`FulfillmentTransitioned.data`). */
export interface DispatchedPayload {
  readonly orderRef: string;
  readonly fromStatus: string;
  readonly toStatus: string;
}

/**
 * `orders.order.cancelled` payload (`services/orders/src/domain/events/order-transitioned.event.ts`). It carries NO
 * order id: the order id is the envelope's `aggregateId`.
 */
export interface CancelledPayload {
  readonly orderNumber: string;
  readonly customerRef: string;
  readonly fromStatus: string;
  readonly toStatus: string;
}

/** The two coordinator methods the handlers call (`OrderStockCleanup`; narrowed so tests can record them). */
export type ShipmentCommitCleanup = Pick<
  OrderStockCleanup,
  "commitDispatchedById" | "cleanupOrder"
>;

export interface ShipmentCommitHandlerDeps {
  readonly cleanup: ShipmentCommitCleanup;
  readonly logger: Logger;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class InventoryShipmentCommitHandler implements EventHandler<
  DispatchedPayload,
  TransactionClient
> {
  readonly eventType = "fulfillment.order.shipment_dispatched";
  readonly eventVersion = 1;
  constructor(private readonly deps: ShipmentCommitHandlerDeps) {}

  handle(): Promise<void> {
    return Promise.reject(new Error("InventoryShipmentCommitHandler requires the atomic path"));
  }

  async handleAtomic(
    event: IntegrationEvent<DispatchedPayload>,
    tx: TransactionClient,
  ): Promise<void> {
    const { logger } = this.deps;
    // Missing tenant → throws → retried → dead-lettered; nothing was read.
    const tenantId = requireEnvelopeTenant(event, "InventoryShipmentCommitHandler");
    await setTenantScope(tx, tenantId);

    // The fulfilment id IS the envelope's aggregate id. Never substitute "the order's newest fulfilment".
    const fulfillmentOrderId = event.aggregateId;
    const orderRef = event.payload?.orderRef;
    if (!UUID.test(fulfillmentOrderId ?? "") || typeof orderRef !== "string" || orderRef === "") {
      logger.warn("inventory.shipment_commit.skipped_legacy_payload", {
        messageId: event.messageId,
      });
      return;
    }

    const context = { messageId: event.messageId, tenantId, fulfillmentOrderId, orderId: orderRef };
    const outcome = await this.deps.cleanup.commitDispatchedById(
      tenantId,
      fulfillmentOrderId,
      tx,
      orderRef,
    );

    if ("skipped" in outcome) {
      // Acknowledged: the event concerns something this worker has no stock effect for. The coordinator wrote nothing.
      logger.warn(`inventory.shipment_commit.${outcome.skipped}`, context);
      return;
    }
    // Per-line anomalies (ambiguous_variant / shortfall / not_reserved) are warned by the coordinator, once, with line
    // ids and quantities. A pure redelivery is the only thing worth a line of its own here.
    const { outcomes } = outcome.result;
    if (outcomes.length > 0 && outcomes.every((line) => line.reason === "already_committed")) {
      logger.info("inventory.shipment_commit.duplicate", context);
    }
  }
}

export class InventoryCancelCleanupHandler implements EventHandler<
  CancelledPayload,
  TransactionClient
> {
  readonly eventType = "orders.order.cancelled";
  readonly eventVersion = 1;
  constructor(private readonly deps: ShipmentCommitHandlerDeps) {}

  handle(): Promise<void> {
    return Promise.reject(new Error("InventoryCancelCleanupHandler requires the atomic path"));
  }

  async handleAtomic(
    event: IntegrationEvent<CancelledPayload>,
    tx: TransactionClient,
  ): Promise<void> {
    const { logger } = this.deps;
    const tenantId = requireEnvelopeTenant(event, "InventoryCancelCleanupHandler");
    await setTenantScope(tx, tenantId);

    // The payload names the order only by its human number; the order id is the aggregate id.
    const orderId = event.aggregateId;
    if (!UUID.test(orderId ?? "")) {
      logger.warn("inventory.cancel_cleanup.skipped_legacy_payload", {
        messageId: event.messageId,
      });
      return;
    }

    const context = { messageId: event.messageId, tenantId, orderId };
    const outcome = await this.deps.cleanup.cleanupOrder(tenantId, orderId, tx);
    if ("skipped" in outcome) {
      logger.warn(`inventory.cancel_cleanup.${outcome.skipped}`, context);
      return;
    }
    logger.info("inventory.cancel_cleanup.settled", {
      ...context,
      commits: outcome.commits.length,
      released: outcome.released,
      units: outcome.units,
    });
  }
}
