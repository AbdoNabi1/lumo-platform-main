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
import { CreateOrderFromCheckout } from "./application/create-order-from-checkout.use-case";
import {
  CompleteDraftFromCheckout,
  CreateDraftOrder,
  DeleteDraftOrder,
  GetDraftOrder,
  ListDraftOrders,
  MarkDraftInvoiceSent,
  SetDraftCheckout,
  UpdateDraftOrder,
} from "./application/draft-orders.use-cases";
import { FindOrderByCheckoutRef } from "./application/find-order-by-checkout-ref.use-case";
import { GetOrder } from "./application/get-order.use-case";
import { GetOrderLinesByIds } from "./application/get-order-lines-by-ids.use-case";
import { GetSalesSummary } from "./application/get-sales-summary.use-case";
import { ListOrders } from "./application/list-orders.use-case";
import { MarkOrderPaid } from "./application/mark-order-paid.use-case";
import {
  AddOrderTags,
  ArchiveOrders,
  GetOrderAnnotations,
  RemoveOrderTags,
  SuggestOrderTags,
  UnarchiveOrders,
  UpdateOrderNote,
} from "./application/order-annotations.use-cases";
import {
  AddOrderComment,
  DeleteOrderComment,
  EditOrderComment,
  ListOrderTimeline,
} from "./application/order-timeline.use-cases";
import {
  AdvanceOrder,
  RequestFulfillment,
  RequestPaymentCapture,
} from "./application/order-lifecycle.use-cases";
import { PlaceOrder } from "./application/place-order.use-case";
import { RecordCheckoutPayment } from "./application/record-checkout-payment.use-case";
import { RefundOrder } from "./application/refund-order.use-case";
import type { SalesSummaryQuery } from "./application/sales-summary";
import type { DraftNumberAllocator, DraftOrderRepository } from "./domain/draft-order-repository";
import type { OrderAnnotationRepository } from "./domain/order-annotations";
import type {
  CheckoutOrderLookup,
  OrderLinesQuery,
  OrderRepository,
} from "./domain/order-repository";
import type { OrderTimelineRepository } from "./domain/order-timeline";
import type {
  InventoryPort,
  NotificationPort,
  OrderNumberAllocator,
  PaymentPort,
  PaymentVoidPort,
  FulfillmentCancelPort,
  StockReleasePort,
  PaymentVerificationPort,
  ShippingPort,
  StaffDirectoryPort,
} from "./application/ports";
import { InMemoryDraftNumberAllocator } from "./infrastructure/in-memory-draft-number-allocator";
import { InMemoryDraftOrderRepository } from "./infrastructure/in-memory-draft-order-repository";
import { InMemoryOrderAnnotationRepository } from "./infrastructure/in-memory-order-annotation-repository";
import { InMemoryOrderNumberAllocator } from "./infrastructure/in-memory-order-number-allocator";
import { InMemoryOrderRepository } from "./infrastructure/in-memory-order-repository";
import { InMemoryOrderTimelineRepository } from "./infrastructure/in-memory-order-timeline-repository";
import { InMemorySalesSummaryQuery } from "./infrastructure/in-memory-sales-summary-query";
import {
  InMemoryInventoryAdapter,
  InMemoryNotificationAdapter,
  InMemoryPaymentAdapter,
  InMemoryPaymentVerificationAdapter,
  InMemoryShippingAdapter,
  InMemoryStaffDirectory,
} from "./infrastructure/in-memory-port-adapters";
import { InMemoryUnitOfWork } from "./infrastructure/in-memory-unit-of-work";
import {
  ORDERS_PUBLISHED_EVENTS,
  OrderEventTranslator,
} from "./infrastructure/order-event-translator";
import { PrismaDraftNumberAllocator } from "./infrastructure/prisma-draft-number-allocator";
import { PrismaDraftOrderRepository } from "./infrastructure/prisma-draft-order-repository";
import { PrismaOrderAnnotationRepository } from "./infrastructure/prisma-order-annotation-repository";
import { PrismaOrderNumberAllocator } from "./infrastructure/prisma-order-number-allocator";
import { PrismaOrderRepository } from "./infrastructure/prisma-order-repository";
import { PrismaOrderTimelineRepository } from "./infrastructure/prisma-order-timeline-repository";
import { PrismaSalesSummaryQuery } from "./infrastructure/prisma-sales-summary-query";
import { GetOrderRefundTotals } from "./application/get-order-refund-totals.use-case";
import { ListOrderRefunds } from "./application/list-order-refunds.use-case";
import { RecordOrderRefund } from "./application/record-order-refund.use-case";
import type { OrderRefundRepository } from "./domain/order-refund-repository";
import type { OrderCancellationRepository } from "./domain/order-cancellation-repository";
import type { OrderEditRepository } from "./domain/order-edit-repository";
import { InMemoryOrderEditRepository } from "./infrastructure/in-memory-order-edit-repository";
import { PrismaOrderEditRepository } from "./infrastructure/prisma-order-edit-repository";
import { InMemoryOrderCancellationRepository } from "./infrastructure/in-memory-order-cancellation-repository";
import { PrismaOrderCancellationRepository } from "./infrastructure/prisma-order-cancellation-repository";
import type { OrderRefundRequestRepository } from "./domain/order-refund-request-repository";
import { InMemoryOrderRefundRequestRepository } from "./infrastructure/in-memory-order-refund-request-repository";
import { PrismaOrderRefundRequestRepository } from "./infrastructure/prisma-order-refund-request-repository";
import { InMemoryOrderRefundRepository } from "./infrastructure/in-memory-order-refund-repository";
import { PrismaOrderRefundRepository } from "./infrastructure/prisma-order-refund-repository";
import { OrderController } from "./interfaces/order.controller";

export interface OrdersWiringDeps {
  readonly serializer: EventSerializer;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /**
   * Gates the admin backoffice `markOrderPaid` action against Payments (Sprint A1 Task 5).
   * Defaults to `InMemoryPaymentVerificationAdapter` (always verifies — no behavior change for
   * existing callers); production composition (`apps/runtime`) supplies a real, Prisma-backed
   * check.
   */
  readonly paymentVerification?: PaymentVerificationPort;
  /**
   * Stage 5 (audit remediation, C-03 partial): the 4 outbound ports `RequestPaymentCapture`/
   * `RequestFulfillment` call. Same `deps.X ?? new InMemoryXAdapter()` convention as
   * `paymentVerification` above; absent ⇒ the offline in-memory stubs, unchanged from before these
   * fields existed. `apps/runtime/src/api.ts` refuses to boot outside `local` while any of the 4
   * are still unresolved (`assertProductionIntegrationPortsConfigured`) — until Stage 6 wires real
   * adapters, every non-local boot is expected to fail closed here, on purpose.
   */
  readonly paymentPort?: PaymentPort;
  readonly inventoryPort?: InventoryPort;
  readonly shippingPort?: ShippingPort;
  readonly notifications?: NotificationPort;
  /**
   * G-126: voids the payment of an order that is cancelled before it was paid. Optional — absent ⇒
   * cancelling an order touches no payment (the offline in-memory pipelines, unchanged).
   */
  readonly paymentVoid?: PaymentVoidPort;
  /** G-130: cancels the open fulfillment order of a cancelled order. Optional, like `paymentVoid`. */
  readonly fulfillmentCancel?: FulfillmentCancelPort;
  /** G-130: releases the stock held for a cancelled order. Optional, like `paymentVoid`. */
  readonly stockRelease?: StockReleasePort;
  /**
   * Production persistence (G-39/C-01). Present ⇒ `PrismaOrderRepository` + `PrismaUnitOfWork`;
   * absent ⇒ in-memory, unchanged. ADR-0014 (WP-10, T10.3): the repository built here is a
   * tenant-agnostic singleton — no `tenantId` at composition time any more.
   */
  readonly prisma?: Database;
  /**
   * Order operations Part 2: whose name a timeline line shows. Absent ⇒ `InMemoryStaffDirectory()`
   * (no names: "Staff"); `apps/admin` supplies the Security-backed adapter in production.
   */
  readonly staffDirectory?: StaffDirectoryPort;
}

export interface WiredOrders {
  readonly orders: OrderController;
  /**
   * The repository behind the controller, exposed (both branches) so the stock cleanup in `@platform/admin`
   * can read an order's immutable line snapshots with ITS transaction (`findById(id, tenantId, tx)`) instead of
   * going through the controller.
   */
  readonly orderRepository: OrderRepository;
  /** What staff chose for each refund. The order repository reads the same rows, so its lines are net of them. */
  readonly refundRequestRepository: OrderRefundRequestRepository;
  /** Who cancelled an order from its page, and why. */
  readonly cancellationRepository: OrderCancellationRepository;
  /** Each edit of an order: who, when, why, before and after. */
  readonly editRepository: OrderEditRepository;
  /** The completed refunds recorded on an order; an order with one is not edited. */
  readonly refundRepository: Pick<OrderRefundRepository, "listByOrder">;
  readonly drainOutbox: () => Promise<number>;
  readonly deliveredEventTypes: readonly string[];
}

/** Builds the `OrderController` from an already-wired repo + unit of work — shared by both the in-memory and Prisma branches so the use-case wiring is written exactly once. */
function buildController(
  orders: OrderRepository & CheckoutOrderLookup & OrderLinesQuery,
  unitOfWork: TransactionalUnitOfWork<unknown>,
  orderNumbers: OrderNumberAllocator,
  sales: SalesSummaryQuery,
  annotations: OrderAnnotationRepository,
  timeline: OrderTimelineRepository,
  refunds: OrderRefundRepository,
  drafts: DraftOrderRepository,
  draftNumbers: DraftNumberAllocator,
  deps: OrdersWiringDeps,
): OrderController {
  const paymentPort = deps.paymentPort ?? new InMemoryPaymentAdapter();
  const inventoryPort = deps.inventoryPort ?? new InMemoryInventoryAdapter();
  const shippingPort = deps.shippingPort ?? new InMemoryShippingAdapter();
  const notifications = deps.notifications ?? new InMemoryNotificationAdapter();
  const paymentVerification = deps.paymentVerification ?? new InMemoryPaymentVerificationAdapter();
  const staff = deps.staffDirectory ?? new InMemoryStaffDirectory();
  const annotationDeps = {
    annotations,
    unitOfWork,
    clock: deps.clock,
    activity: { timeline, staff, idGenerator: deps.idGenerator },
  };
  const timelineDeps = {
    annotations,
    timeline,
    staff,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
    unitOfWork,
  };
  const draftDeps = {
    drafts,
    draftNumbers,
    unitOfWork,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
    annotations,
    activity: { timeline, staff, idGenerator: deps.idGenerator },
  };

  return new OrderController({
    recordOrderRefund: new RecordOrderRefund({
      orders,
      refunds,
      unitOfWork,
      idGenerator: deps.idGenerator,
    }),
    listOrderRefunds: new ListOrderRefunds({ refunds }),
    getOrderRefundTotals: new GetOrderRefundTotals({ refunds }),
    placeOrder: new PlaceOrder({
      orders,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      orderNumbers,
    }),
    markOrderPaid: new MarkOrderPaid({
      orders,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      paymentVerification,
    }),
    refundOrder: new RefundOrder({
      orders,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
    }),
    createOrderFromCheckout: new CreateOrderFromCheckout({
      orders,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      orderNumbers,
    }),
    advanceOrder: new AdvanceOrder({
      orders,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      notifications,
      ...(deps.paymentVoid !== undefined ? { paymentVoid: deps.paymentVoid } : {}),
      ...(deps.fulfillmentCancel !== undefined
        ? { fulfillmentCancel: deps.fulfillmentCancel }
        : {}),
      ...(deps.stockRelease !== undefined ? { stockRelease: deps.stockRelease } : {}),
    }),
    requestPaymentCapture: new RequestPaymentCapture({
      orders,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      paymentPort,
      notifications,
    }),
    requestFulfillment: new RequestFulfillment({
      orders,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      inventoryPort,
      shippingPort,
      notifications,
    }),
    recordCheckoutPayment: new RecordCheckoutPayment({
      orders,
      unitOfWork,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
    }),
    getOrder: new GetOrder({ orders }),
    getOrderLinesByIds: new GetOrderLinesByIds({ orders }),
    findOrderByCheckoutRef: new FindOrderByCheckoutRef({ orders }),
    listOrders: new ListOrders({ orders }),
    getSalesSummary: new GetSalesSummary({ sales }),
    archiveOrders: new ArchiveOrders(annotationDeps),
    unarchiveOrders: new UnarchiveOrders(annotationDeps),
    getOrderAnnotations: new GetOrderAnnotations({ annotations }),
    updateOrderNote: new UpdateOrderNote(annotationDeps),
    addOrderTags: new AddOrderTags(annotationDeps),
    removeOrderTags: new RemoveOrderTags(annotationDeps),
    suggestOrderTags: new SuggestOrderTags({ annotations }),
    addOrderComment: new AddOrderComment(timelineDeps),
    editOrderComment: new EditOrderComment(timelineDeps),
    deleteOrderComment: new DeleteOrderComment(timelineDeps),
    listOrderTimeline: new ListOrderTimeline({ timeline }),
    createDraftOrder: new CreateDraftOrder(draftDeps),
    updateDraftOrder: new UpdateDraftOrder(draftDeps),
    deleteDraftOrder: new DeleteDraftOrder(draftDeps),
    getDraftOrder: new GetDraftOrder({ drafts }),
    listDraftOrders: new ListDraftOrders({ drafts }),
    markDraftInvoiceSent: new MarkDraftInvoiceSent(draftDeps),
    setDraftCheckout: new SetDraftCheckout(draftDeps),
    completeDraftFromCheckout: new CompleteDraftFromCheckout(draftDeps),
  });
}

/**
 * Composition root for the Orders context. Prisma slice (`PrismaOrderRepository` +
 * `PrismaUnitOfWork`) when `prisma` is present; else in-memory, including offline stubs for the 4
 * outbound ports (production swaps these for the Payments/Inventory/Shipping/Notifications
 * adapters, or the ADR-0012 saga's own activities — untouched by this composition change).
 */
export function wireOrders(deps: OrdersWiringDeps): WiredOrders {
  if (deps.prisma !== undefined) {
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(deps.prisma),
      translator: new OrderEventTranslator(),
      serializer: deps.serializer,
      clock: deps.clock,
      producer: "orders",
    });
    // ADR-0014, WP-10 T10.3: no tenantId at composition time — every repository takes it per
    // call and merges it into the event context at write time.
    const context = rootEventContext(deps.idGenerator);
    const orders = new PrismaOrderRepository({ prisma: deps.prisma, outbox, context });
    const unitOfWork = new PrismaUnitOfWork(deps.prisma);

    return {
      orderRepository: orders,
      refundRequestRepository: new PrismaOrderRefundRequestRepository({ prisma: deps.prisma }),
      cancellationRepository: new PrismaOrderCancellationRepository({ prisma: deps.prisma }),
      editRepository: new PrismaOrderEditRepository({ prisma: deps.prisma }),
      refundRepository: new PrismaOrderRefundRepository({ prisma: deps.prisma }),
      orders: buildController(
        orders,
        unitOfWork,
        new PrismaOrderNumberAllocator(),
        new PrismaSalesSummaryQuery({ prisma: deps.prisma }),
        new PrismaOrderAnnotationRepository({ prisma: deps.prisma }),
        new PrismaOrderTimelineRepository({ prisma: deps.prisma }),
        new PrismaOrderRefundRepository({ prisma: deps.prisma }),
        new PrismaDraftOrderRepository({ prisma: deps.prisma }),
        new PrismaDraftNumberAllocator(),
        deps,
      ),
      drainOutbox: async () => 0,
      deliveredEventTypes: [],
    };
  }

  const outboxStore = new InMemoryOutboxStore();
  const outboxWriter = new OutboxWriter({
    store: outboxStore,
    translator: new OrderEventTranslator(),
    serializer: deps.serializer,
    clock: deps.clock,
    producer: "orders",
  });
  const context = rootEventContext(deps.idGenerator);

  const refunds = new InMemoryOrderRefundRepository({ clock: deps.clock });
  const refundSumFor = (tenantId: string, orderId: string) => refunds.sumFor(tenantId, orderId);
  const refundRequests = new InMemoryOrderRefundRequestRepository();
  const orders = new InMemoryOrderRepository({
    outbox: outboxWriter,
    context,
    refundSumFor,
    refundedUnitsFor: (tenantId, orderId) => refundRequests.unitsFor(tenantId, orderId),
  });
  const unitOfWork = new InMemoryUnitOfWork();
  const controller = buildController(
    orders,
    unitOfWork,
    new InMemoryOrderNumberAllocator(),
    new InMemorySalesSummaryQuery({
      ordersOf: (tenantId) => orders.ordersOf(tenantId),
      refundSumFor,
      refundedUnitsFor: (tenantId, orderId) => refundRequests.unitsFor(tenantId, orderId, ["done"]),
      isArchived: (orderId, tenantId) => orders.archivedAtOf(orderId, tenantId) !== null,
    }),
    new InMemoryOrderAnnotationRepository({ orders }),
    new InMemoryOrderTimelineRepository(),
    refunds,
    new InMemoryDraftOrderRepository(),
    new InMemoryDraftNumberAllocator(),
    deps,
  );

  const bus = new InMemoryEventBus();
  const delivered: string[] = [];
  const sink: Subscriber = async (record) => {
    delivered.push(record.headers.type ?? record.topic);
  };
  for (const eventType of ORDERS_PUBLISHED_EVENTS) {
    bus.subscribe(`${eventType}.v1`, sink);
  }

  const relay = new OutboxRelay({
    store: outboxStore,
    publisher: new InMemoryEventPublisher(bus),
    clock: deps.clock,
  });

  return {
    orders: controller,
    orderRepository: orders,
    refundRequestRepository: refundRequests,
    cancellationRepository: new InMemoryOrderCancellationRepository(),
    editRepository: new InMemoryOrderEditRepository(),
    refundRepository: refunds,
    drainOutbox: () => relay.drainOnce(),
    deliveredEventTypes: delivered,
  };
}
