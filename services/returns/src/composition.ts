import type { Clock, IdGenerator } from "@platform/contracts";
import { PrismaOutboxStore, type Database } from "@platform/db";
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
import { AcceptItems } from "./application/accept-items.use-case";
import { CreateReturnRequest } from "./application/create-return-request.use-case";
import { FinishReturnRefund } from "./application/finish-return-refund.use-case";
import { GetReturnByOrder } from "./application/get-return-by-order.use-case";
import { InspectItems } from "./application/inspect-items.use-case";
import { ListReturnsByOrder } from "./application/list-returns-by-order.use-case";
import { MarkReturnReceived } from "./application/mark-return-received.use-case";
import { RejectItems } from "./application/reject-items.use-case";
import {
  AdvanceReturn,
  DecideApproval,
  DecideResolution,
  GenerateRma,
  ReceivePackage,
} from "./application/return-lifecycle.use-cases";
import type {
  PaymentsPort,
  RefundVerificationPort,
  ReturnOrdersPort,
  ReturnStockPort,
  ShippingPort,
  TenantScopedUnitOfWork,
} from "./application/ports";
import type { ReturnRequestRepository } from "./domain/return-request-repository";
import { InMemoryReturnRequestRepository } from "./infrastructure/in-memory-return-request-repository";
import {
  InMemoryNotificationAdapter,
  InMemoryOrdersAdapter,
  InMemoryPaymentsAdapter,
  InMemoryRefundVerificationAdapter,
} from "./infrastructure/in-memory-port-adapters";
import { UnavailableReturnStockPort } from "./infrastructure/unavailable-return-stock-port";
import { InMemoryReturnOrders } from "./infrastructure/in-memory-return-orders";
import { InMemoryTenantScopedUnitOfWork } from "./infrastructure/in-memory-unit-of-work";
import { PrismaReturnRequestRepository } from "./infrastructure/prisma-return-request-repository";
import {
  PrismaTenantUnitOfWork,
  RETURNS_TRANSACTION_OPTIONS,
} from "./infrastructure/prisma-tenant-unit-of-work";
import {
  RETURNS_PUBLISHED_EVENTS,
  ReturnsEventTranslator,
} from "./infrastructure/returns-event-translator";
import { ReturnsController } from "./interfaces/returns.controller";

export interface ReturnsWiringDeps {
  readonly serializer: EventSerializer;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  /**
   * Production persistence (G-39/C-01). Present ⇒ `PrismaReturnRequestRepository` +
   * `PrismaUnitOfWork`; absent ⇒ in-memory, unchanged. The 4 reference-only outbound ports stay
   * in-memory in both branches — out of scope for C-01. `ReceivePackage`'s warehouse-callback dedup
   * (Phase A.18) is no longer a separate port — it reads `ReturnRequest.attempts` directly, so it
   * is automatically Prisma-backed and tx-scoped whenever the aggregate itself is. ADR-0014 (WP-10,
   * T10.3): the repository built here is a tenant-agnostic singleton — no `tenantId` at
   * composition time any more.
   */
  readonly prisma?: Database;
  /**
   * Gates `DecideResolution`'s staff-decided refund amount against the order's refundable ceiling
   * (Phase A.1, F-04). Passed straight through to `DecideResolution` below; defaults to Returns'
   * own always-verify in-memory stub when absent — no behavior change for existing callers.
   */
  readonly refundVerification?: RefundVerificationPort;
  /**
   * Executes an approved refund against Payments (Phase A.3). Passed straight through to
   * `DecideResolution` below; defaults to Returns' own offline no-op stub when absent — no
   * behavior change for existing callers/tests. Unlike `refundVerification` (a read-only bound
   * check), this is the actual write side effect: production wires it to a real adapter that
   * reaches Payments' own `RefundPaymentLifecycle` (see `apps/runtime/src/composition.ts`,
   * `PrismaPaymentsPortAdapter`).
   */
  readonly paymentsPort?: PaymentsPort;
  /**
   * The authoritative order facts (lock + lines + aliases + shipment evidence), read in the caller's transaction.
   * REQUIRED with `prisma` (a Prisma graph that cannot read orders must not boot: it would trust client input);
   * the in-memory default is EMPTY — every order unknown — so nothing can open a return unless a test seeded it
   * (`InMemoryReturnOrders.seed`).
   */
  readonly orders?: ReturnOrdersPort;
  /**
   * The stock side of an accepted restock and its accept preview (the coordinator `apps/admin` builds over Inventory).
   * REQUIRED with `prisma`: a Prisma graph that cannot touch stock must not boot. The in-memory default is
   * `UnavailableReturnStockPort`, which refuses every restock and every preview.
   */
  readonly stock?: ReturnStockPort;
  /**
   * The tenant-scoped transaction every use case runs in. `apps/admin` passes Inventory's unit of work so there is one
   * transaction machinery; absent ⇒ Returns' own (`PrismaTenantUnitOfWork` / in-memory with scoped rollback).
   */
  readonly tenantUnitOfWork?: TenantScopedUnitOfWork;
  /**
   * Verifies a legacy `/receive` shipment with Shipping. OPTIONAL and NEVER defaulted to a stub: no production Shipping
   * adapter exists, so by default the legacy receipt is an explicitly unverified staff receipt that claims no carrier
   * verification (an always-true default would turn "nobody checked" into "verified").
   */
  readonly shippingPort?: ShippingPort;
}

export interface WiredReturns {
  readonly returns: ReturnsController;
  readonly drainOutbox: () => Promise<number>;
  readonly deliveredEventTypes: readonly string[];
  /** The SAME repository instance the controller uses (one persistence graph, never a second one). */
  readonly repository: ReturnRequestRepository;
}

/** Builds the `ReturnsController` from an already-wired repo + unit of work — shared by both branches so the use-case wiring is written exactly once. */
function buildController(
  returns: ReturnRequestRepository,
  unitOfWork: TenantScopedUnitOfWork,
  orders: ReturnOrdersPort,
  deps: ReturnsWiringDeps,
): ReturnsController {
  const ordersPort = new InMemoryOrdersAdapter();
  const notifications = new InMemoryNotificationAdapter();
  const paymentsPort = deps.paymentsPort ?? new InMemoryPaymentsAdapter();
  const stock = deps.stock ?? new UnavailableReturnStockPort();
  const refundVerification = deps.refundVerification ?? new InMemoryRefundVerificationAdapter();

  const lifecycleDeps = {
    returns,
    unitOfWork,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
    ordersPort,
    notifications,
  };

  return new ReturnsController({
    createReturnRequest: new CreateReturnRequest({
      returns,
      unitOfWork,
      orders,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
    }),
    decideApproval: new DecideApproval(lifecycleDeps),
    generateRma: new GenerateRma(lifecycleDeps),
    receivePackage: new ReceivePackage({
      ...lifecycleDeps,
      ...(deps.shippingPort === undefined ? {} : { shippingPort: deps.shippingPort }),
    }),
    markReturnReceived: new MarkReturnReceived(lifecycleDeps),
    inspectItems: new InspectItems(lifecycleDeps),
    rejectItems: new RejectItems(lifecycleDeps),
    acceptItems: new AcceptItems({ ...lifecycleDeps, orders, stock }),
    advanceReturn: new AdvanceReturn({ ...lifecycleDeps, paymentsPort }),
    decideResolution: new DecideResolution({ ...lifecycleDeps, paymentsPort, refundVerification }),
    finishReturnRefund: new FinishReturnRefund({ ...lifecycleDeps, paymentsPort }),
    getReturnByOrder: new GetReturnByOrder({ returnRequests: returns, unitOfWork, orders }),
    listReturnsByOrder: new ListReturnsByOrder({
      returns,
      unitOfWork,
      orders,
      stock,
      paymentsPort,
    }),
  });
}

/**
 * Composition root for the Returns context. Prisma slice (`PrismaReturnRequestRepository` +
 * `PrismaUnitOfWork`) when `prisma` is present; else in-memory, including the 4 reference-only
 * outbound ports (production swaps these for the real Orders/Payments/Inventory/Shipping adapters
 * at the composition root — untouched by this change).
 */
export function wireReturns(deps: ReturnsWiringDeps): WiredReturns {
  if (deps.prisma !== undefined) {
    const outbox = new OutboxWriter({
      store: new PrismaOutboxStore(deps.prisma),
      translator: new ReturnsEventTranslator(),
      serializer: deps.serializer,
      clock: deps.clock,
      producer: "returns",
    });
    // ADR-0014, WP-10 T10.3: no tenantId at composition time — every repository takes it per
    // call and merges it into the event context at write time.
    const context = rootEventContext(deps.idGenerator);
    const returns = new PrismaReturnRequestRepository({ prisma: deps.prisma, outbox, context });
    if (deps.orders === undefined) {
      throw new Error("wireReturns: a ReturnOrdersPort is required when prisma is present");
    }
    // A production graph that cannot touch stock must not boot: the refusing default is for the in-memory graph only.
    if (deps.stock === undefined) {
      throw new Error("wireReturns: a ReturnStockPort is required when prisma is present");
    }
    const unitOfWork =
      deps.tenantUnitOfWork ?? new PrismaTenantUnitOfWork(deps.prisma, RETURNS_TRANSACTION_OPTIONS);

    return {
      returns: buildController(returns, unitOfWork, deps.orders, deps),
      drainOutbox: async () => 0,
      deliveredEventTypes: [],
      repository: returns,
    };
  }

  const outboxStore = new InMemoryOutboxStore();
  const outboxWriter = new OutboxWriter({
    store: outboxStore,
    translator: new ReturnsEventTranslator(),
    serializer: deps.serializer,
    clock: deps.clock,
    producer: "returns",
  });
  const context = rootEventContext(deps.idGenerator);

  const returns = new InMemoryReturnRequestRepository({
    outbox: outboxWriter,
    context,
    now: () => deps.clock.now(),
  });
  const unitOfWork = deps.tenantUnitOfWork ?? new InMemoryTenantScopedUnitOfWork();
  const controller = buildController(
    returns,
    unitOfWork,
    deps.orders ?? new InMemoryReturnOrders(),
    deps,
  );

  const bus = new InMemoryEventBus();
  const delivered: string[] = [];
  const sink: Subscriber = async (record) => {
    delivered.push(record.headers.type ?? record.topic);
  };
  for (const eventType of RETURNS_PUBLISHED_EVENTS) {
    bus.subscribe(`${eventType}.v1`, sink);
  }

  const relay = new OutboxRelay({
    store: outboxStore,
    publisher: new InMemoryEventPublisher(bus),
    clock: deps.clock,
  });

  return {
    returns: controller,
    drainOutbox: () => relay.drainOnce(),
    deliveredEventTypes: delivered,
    repository: returns,
  };
}
