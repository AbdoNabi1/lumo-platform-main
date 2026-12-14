import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, PrismaUnitOfWork, type Database } from "@platform/db";
import type { EventSerializer } from "@platform/domain-events";
import {
  InMemoryEventBus,
  InMemoryEventPublisher,
  InMemoryOutboxStore,
  OutboxRelay,
  OutboxWriter,
  rootEventContext,
  type Subscriber,
} from "@platform/messaging";
import type { TransactionalUnitOfWork } from "@platform/repository";
import {
  AttachCarrierShipment,
  DetachCarrierShipment,
  MirrorShipmentStatus,
  PrepareForCarrierShipment,
} from "./application/carrier-fulfillment.use-cases";
import { CreateFulfillment } from "./application/create-fulfillment.use-case";
import { EnsureCarrierTarget } from "./application/ensure-carrier-target.use-case";
import type {
  NotificationPort,
  OrderLinesPort,
  OrderStockGatePort,
  ShippingProviderPort,
} from "./application/ports";
import { CreateShipment } from "./application/create-shipment.use-case";
import { AdvanceFulfillment } from "./application/fulfillment-lifecycle.use-cases";
import { MarkFulfillmentShipped } from "./application/mark-fulfillment-shipped.use-case";
import { GetFulfillmentById } from "./application/get-fulfillment-by-id.use-case";
import { GetFulfillmentByOrder } from "./application/get-fulfillment-by-order.use-case";
import { GetAllFulfillmentsByOrders } from "./application/get-all-fulfillments-by-orders.use-case";
import { GetFulfillmentsByOrders } from "./application/get-fulfillments-by-orders.use-case";
import { ListFulfillmentsByOrder } from "./application/list-fulfillments-by-order.use-case";
import { RecordCarrierWebhook } from "./application/record-carrier-webhook.use-case";
import { RequestReservation } from "./application/request-reservation.use-case";
import type { FulfillmentOrderRepository } from "./domain/fulfillment-order-repository";
import { InMemoryFulfillmentOrderRepository } from "./infrastructure/in-memory-fulfillment-order-repository";
import {
  InMemoryInventoryAdapter,
  InMemoryNotificationAdapter,
  InMemoryOrderStockGate,
  InMemoryOrdersAdapter,
  InMemoryProcessedCarrierWebhookStore,
  InMemoryShippingProvider,
  NoOrderLines,
} from "./infrastructure/in-memory-port-adapters";
import { InMemoryUnitOfWork } from "./infrastructure/in-memory-unit-of-work";
import {
  FULFILLMENT_PUBLISHED_EVENTS,
  FulfillmentEventTranslator,
} from "./infrastructure/fulfillment-event-translator";
import { PrismaFulfillmentOrderRepository } from "./infrastructure/prisma-fulfillment-order-repository";
import { PrismaOrderStockGate } from "./infrastructure/prisma-order-stock-gate";
import { FulfillmentController } from "./interfaces/fulfillment.controller";

export interface FulfillmentWiringDeps {
  readonly serializer: EventSerializer;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /**
   * Production persistence (G-39/C-01). Present ⇒ `PrismaFulfillmentOrderRepository` +
   * `PrismaUnitOfWork`; absent ⇒ in-memory, unchanged. The Orders/Inventory/Notification outbound
   * ports stay in-memory in both branches — out of scope for C-01; the offline `ShippingProviderPort`
   * stub exists ONLY in the in-memory branch (the Prisma graph has none and refuses a generic
   * "request shipment" with 409 `SHIPMENT_PROVIDER_UNAVAILABLE`). ADR-0014 (WP-10, T10.3): the repository
   * built here is a tenant-agnostic singleton — no `tenantId` at composition time any more.
   */
  readonly prisma?: Database;
  /**
   * Wave 2b: the customer "your order shipped" mail. Absent ⇒ the offline no-op, unchanged. Named
   * apart from the other contexts' `notifications` fields because one deps object feeds them all.
   */
  readonly fulfillmentNotifications?: NotificationPort;
  /**
   * Wave 3b-1b-2: the transaction-aware reader of an order's lines, called inside the locked create
   * transaction. Absent ⇒ `NoOrderLines` (answers "no such order"), so a create is refused with a
   * 404, never accepted unchecked.
   */
  readonly orderLines?: OrderLinesPort;
  /**
   * Wave 3b-1b-2: `PARTIAL_FULFILLMENT_ENABLED` (read once at boot by the runtime). Absent or
   * false ⇒ the API still enforces capacity but refuses a SECOND consuming fulfilment of an order
   * (`PARTIAL_FULFILLMENT_DISABLED`), so no multi-fulfilment state is created.
   */
  readonly partialFulfillmentEnabled?: boolean;
}

/**
 * The Fulfillment unit of work's transaction budget. A dispatch-persisting transaction waits on the
 * Orders row lock (up to its 15 s `lock_timeout`) before it can write, so Prisma's 5 s interactive
 * default would abort it first. Same numbers as Inventory's production unit of work.
 */
export const FULFILLMENT_TRANSACTION_OPTIONS = { timeoutMs: 30_000, maxWaitMs: 10_000 } as const;

export interface WiredFulfillment {
  readonly fulfillment: FulfillmentController;
  /**
   * The repository behind the controller, exposed (both branches) so the cancellation cleanup in
   * `@platform/admin` can read fulfilments with ITS transaction instead of going through the controller.
   */
  readonly fulfillmentOrders: FulfillmentOrderRepository;
  readonly drainOutbox: () => Promise<number>;
  readonly deliveredEventTypes: readonly string[];
}

/** Builds the `FulfillmentController` from an already-wired repo + unit of work — shared by both branches so the use-case wiring is written exactly once. */
function buildController(
  fulfillmentOrders: FulfillmentOrderRepository,
  unitOfWork: TransactionalUnitOfWork<unknown>,
  deps: FulfillmentWiringDeps,
  orderStockGate: OrderStockGatePort,
  shippingProvider: ShippingProviderPort | undefined,
): FulfillmentController {
  const ordersPort = new InMemoryOrdersAdapter();
  const inventoryPort = new InMemoryInventoryAdapter();
  const notifications = deps.fulfillmentNotifications ?? new InMemoryNotificationAdapter();
  const processedCarrierWebhooks = new InMemoryProcessedCarrierWebhookStore();

  const lifecycleDeps = {
    fulfillmentOrders,
    unitOfWork,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
    ordersPort,
    notifications,
    orderStockGate,
  };

  const requestReservation = new RequestReservation({ ...lifecycleDeps, inventoryPort });

  return new FulfillmentController({
    createFulfillment: new CreateFulfillment({
      fulfillmentOrders,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      orderLines: deps.orderLines ?? new NoOrderLines(),
      orderStockGate,
      partialFulfillmentEnabled: deps.partialFulfillmentEnabled === true,
    }),
    ensureCarrierTarget: new EnsureCarrierTarget({
      fulfillmentOrders,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      orderLines: deps.orderLines ?? new NoOrderLines(),
      orderStockGate,
    }),
    advanceFulfillment: new AdvanceFulfillment(lifecycleDeps),
    requestReservation,
    createShipment: new CreateShipment({ ...lifecycleDeps, shippingProvider }),
    recordCarrierWebhook: new RecordCarrierWebhook({
      fulfillmentOrders,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      processedCarrierWebhooks,
      orderStockGate,
    }),
    getFulfillmentByOrder: new GetFulfillmentByOrder({ fulfillmentOrders }),
    getFulfillmentsByOrders: new GetFulfillmentsByOrders({ fulfillmentOrders }),
    getAllFulfillmentsByOrders: new GetAllFulfillmentsByOrders({ fulfillmentOrders }),
    getFulfillmentById: new GetFulfillmentById({ fulfillmentOrders }),
    listFulfillmentsByOrder: new ListFulfillmentsByOrder({ fulfillmentOrders }),
    markFulfillmentShipped: new MarkFulfillmentShipped(lifecycleDeps),
    prepareForCarrierShipment: new PrepareForCarrierShipment({
      ...lifecycleDeps,
      requestReservation,
    }),
    attachCarrierShipment: new AttachCarrierShipment(lifecycleDeps),
    detachCarrierShipment: new DetachCarrierShipment(lifecycleDeps),
    mirrorShipmentStatus: new MirrorShipmentStatus(lifecycleDeps),
  });
}

/**
 * Composition root for the Fulfillment context. Prisma slice
 * (`PrismaFulfillmentOrderRepository` + `PrismaUnitOfWork`) when `prisma` is present; else
 * in-memory, including an offline `ShippingProviderPort` stub (in-memory ONLY) and the 3
 * reference-only outbound ports (production swaps these for the real context adapters — untouched
 * by this change). The Prisma graph wires NO shipping provider: generic shipment requests are refused.
 */
export function wireFulfillment(deps: FulfillmentWiringDeps): WiredFulfillment {
  if (deps.prisma !== undefined) {
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(deps.prisma),
      translator: new FulfillmentEventTranslator(),
      serializer: deps.serializer,
      clock: deps.clock,
      producer: "fulfillment",
    });
    // ADR-0014, WP-10 T10.3: no tenantId at composition time — every repository takes it per
    // call and merges it into the event context at write time.
    const context = rootEventContext(deps.idGenerator);
    const fulfillmentOrders = new PrismaFulfillmentOrderRepository({
      prisma: deps.prisma,
      outbox,
      context,
    });
    const unitOfWork = new PrismaUnitOfWork(deps.prisma, FULFILLMENT_TRANSACTION_OPTIONS);

    return {
      // No `ShippingProviderPort` in the production graph: a generic "request shipment" is refused with
      // 409 SHIPMENT_PROVIDER_UNAVAILABLE rather than fabricating a carrier id (the offline stub is the
      // in-memory branch's, below). Real carriers attach through the carrier-shipping path.
      fulfillment: buildController(
        fulfillmentOrders,
        unitOfWork,
        deps,
        new PrismaOrderStockGate(),
        undefined,
      ),
      fulfillmentOrders,
      drainOutbox: async () => 0,
      deliveredEventTypes: [],
    };
  }

  const outboxStore = new InMemoryOutboxStore();
  const outboxWriter = new OutboxWriter({
    store: outboxStore,
    translator: new FulfillmentEventTranslator(),
    serializer: deps.serializer,
    clock: deps.clock,
    producer: "fulfillment",
  });
  const context = rootEventContext(deps.idGenerator);

  const fulfillmentOrders = new InMemoryFulfillmentOrderRepository({
    outbox: outboxWriter,
    context,
  });
  const unitOfWork = new InMemoryUnitOfWork();
  const controller = buildController(
    fulfillmentOrders,
    unitOfWork,
    deps,
    new InMemoryOrderStockGate(),
    new InMemoryShippingProvider(),
  );

  const bus = new InMemoryEventBus();
  const delivered: string[] = [];
  const sink: Subscriber = async (record) => {
    delivered.push(record.headers.type ?? record.topic);
  };
  for (const eventType of FULFILLMENT_PUBLISHED_EVENTS) {
    bus.subscribe(`${eventType}.v1`, sink);
  }

  const relay = new OutboxRelay({
    store: outboxStore,
    publisher: new InMemoryEventPublisher(bus),
    clock: deps.clock,
  });

  return {
    fulfillment: controller,
    fulfillmentOrders,
    drainOutbox: () => relay.drainOnce(),
    deliveredEventTypes: delivered,
  };
}
