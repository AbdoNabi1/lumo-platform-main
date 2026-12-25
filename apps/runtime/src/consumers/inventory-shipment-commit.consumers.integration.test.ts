import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { OrderStockCleanup } from "@platform/admin";
import type { Clock, IdGenerator } from "@platform/contracts";
import {
  lockOrderForStock,
  PrismaOutboxStore,
  PrismaProcessedEventStore,
  PrismaUnitOfWork,
  setTenantScope,
  type Database,
  type TransactionClient,
} from "@platform/db";
import {
  createTestPrismaClient,
  ensureRlsProbeRole,
  runWithRlsEnforced,
  runWithRlsRoleUnscoped,
  setRlsProbeRole,
} from "@platform/db/testing";
import {
  JsonEventSerializer,
  topicFor,
  type EventSerializer,
  type IntegrationEvent,
} from "@platform/domain-events";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import {
  wireFulfillment,
  type FulfillmentController,
  type OrderLineFact,
  type OrderLinesPort,
} from "@platform/fulfillment";
import {
  CommitFulfillmentStock,
  ReleaseOrderReservations,
  wireInventory,
  type InventoryItemRepository,
} from "@platform/inventory";
import { HealthRegistry } from "@platform/health";
import {
  EventConsumer,
  InMemoryDeadLetterStore,
  OutboxWriter,
  RetryPolicy,
  rootEventContext,
  type DirectConsumer,
  type IncomingMessage,
  type ProcessedEventStore,
} from "@platform/messaging";
import { OrderEventTranslator, PrismaOrderRepository } from "@platform/orders";
import type { Logger } from "@platform/utils";
import { buildRuntimeCore, type RuntimeCore } from "../composition";
import { loadRuntimeConfig } from "../config";
import {
  buildShipmentCommitReconciler,
  SHIPMENT_COMMIT_RECONCILE_GROUP,
} from "../inventory/shipment-commit-reconciler";
import {
  KIND_CHECK_SIX_KINDS,
  normalizeCheckDefinition,
  probeShipmentCommitSchema,
} from "../inventory/shipment-commit-schema";
import { readTenantDirectoryPage } from "../inventory/tenant-directory-reader";
import { startOutboxDelivery } from "../outbox-delivery-runtime";
import { startWorker } from "../worker";
import {
  buildOrderStockCleanup,
  INVENTORY_CANCEL_CLEANUP_GROUP,
  INVENTORY_SHIPMENT_COMMIT_GROUP,
} from "./inventory-shipment-commit.consumers";
import {
  hasSelectiveAdjustmentProbe,
  hasTenantBoundedAdjustmentScan,
  planNodes,
  seqScansOfAdjustments,
  usesIndex,
} from "./explain-plan";
import {
  InventoryCancelCleanupHandler,
  InventoryShipmentCommitHandler,
  type CancelledPayload,
  type DispatchedPayload,
} from "./inventory-shipment-commit.handlers";

/**
 * Wave 3b-1b-1 T3-C: the REAL dispatch + cancel-cleanup handlers, `OrderStockCleanup`, the stock coordinator,
 * the Prisma stores, `PrismaUnitOfWork`, the Postgres inbox and `EventConsumer`, plus the REAL reconciler, driven
 * against a throwaway PostgreSQL with every migration applied (CI `db-integration`; never production). Skipped without
 * `DATABASE_URL_TEST`, so a skipped run proves nothing.
 *
 * Isolation and honesty rules:
 *  - every handler/reconciler transaction runs as the throwaway NOBYPASSRLS probe role (`rls_probe`) with
 *    `app.tenant_id` INITIALLY UNSET — a handler that did not scope its own transaction would see nothing (the same
 *    shape as `runWithRlsRoleUnscoped`). The superuser connection is used only to seed and to read the truth back.
 *  - stock, reservations, orders and fulfilments are seeded through the production use cases (`receive`, `reserve`,
 *    `create`, `markShipped`), never hand-built rows (the one exception is the zero-effect filler of the starvation
 *    case, which needs no order or stock by design).
 *  - failure injection wraps the REAL stores/coordinator and throws at the chosen step; nothing counts a write that
 *    a rolled-back transaction should have undone.
 *  - concurrency is forced with a held order lock and `pg_blocking_pids`, never with sleeps.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

const DISPATCH_TOPIC = topicFor("fulfillment.order.shipment_dispatched", 1);
const CANCEL_TOPIC = topicFor("orders.order.cancelled", 1);
const LONG = { timeoutMs: 30_000, maxWaitMs: 10_000 } as const;

const RLS_TABLES = [
  { schema: "orders", table: "orders" },
  { schema: "orders", table: "order_events" },
  { schema: "orders", table: "order_items" },
  { schema: "orders", table: "order_refund_requests" },
  { schema: "orders", table: "order_refund_request_lines" },
  { schema: "orders", table: "order_shipping_addresses" },
  { schema: "fulfillment", table: "fulfillment_orders" },
  { schema: "fulfillment", table: "fulfillment_attempts" },
  { schema: "inventory", table: "inventory_items" },
  { schema: "inventory", table: "reservations" },
  { schema: "inventory", table: "inventory_adjustments" },
  { schema: "platform", table: "outbox" },
  { schema: "platform", table: "inbox_processed_events" },
  { schema: "tenancy", table: "tenants" },
] as const;

const ids: IdGenerator = { generate: () => crypto.randomUUID() };
const clock: Clock = { now: () => new Date() };

interface LogLine {
  readonly level: "info" | "warn" | "error";
  readonly message: string;
  readonly fields: Record<string, unknown>;
}

function recordingLogger(sink: LogLine[]): Logger {
  const logger: Logger = {
    debug: () => undefined,
    info: (message, fields) => void sink.push({ level: "info", message, fields: fields ?? {} }),
    warn: (message, fields) => void sink.push({ level: "warn", message, fields: fields ?? {} }),
    error: (message, fields) => void sink.push({ level: "error", message, fields: fields ?? {} }),
    child: () => logger,
  };
  return logger;
}

/**
 * A `Database` whose interactive transactions all run as the enforcing probe role with NO tenant scope set. Anything
 * built on it (`PrismaUnitOfWork`, `runInTenantTransaction`, the repositories, the reconciler) is judged by the real
 * `tenant_isolation` policies, exactly like a `PrismaUnitOfWork` transaction under a non-bypass production role.
 */
function enforcing(prisma: Database): Database {
  return new Proxy(prisma, {
    get(target, property) {
      if (property === "$transaction") {
        return (work: unknown, options?: unknown) =>
          typeof work === "function"
            ? target.$transaction(async (tx) => {
                await setRlsProbeRole(tx);
                return (work as (client: TransactionClient) => Promise<unknown>)(tx);
              }, options as never)
            : target.$transaction(work as never, options as never);
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** Delegates to the real `PrismaProcessedEventStore`; can fail the marker write or hide an existing marker. */
class InjectedInbox implements ProcessedEventStore {
  failRecord = false;
  hideExisting = false;
  constructor(private readonly real: ProcessedEventStore) {}
  has(id: string): Promise<boolean> {
    return this.hideExisting ? Promise.resolve(false) : this.real.has(id);
  }
  recordIfNew(id: string, processedAt: string, tx?: unknown): Promise<boolean> {
    if (this.failRecord) return Promise.reject(new Error("injected inbox failure"));
    return this.real.recordIfNew(id, processedAt, tx);
  }
}

interface Hooks {
  /** Runs after the coordinator's `commit.executeIn` returned (its writes are done), before anything else. */
  afterCommit?: () => void | Promise<void>;
  /** The Nth `items.save` of the run throws (1-based). */
  failSaveNumber?: number;
  /** The order-lock timeout (`lock_timeout`), shortened so a held lock times out inside a test. */
  lockTimeoutMs?: number;
  /** Called when the order lock attempt failed (timeout) — a test releases its holder here. */
  onLockFailed?: () => void;
}

interface SeededLine {
  readonly lineId: string;
  readonly productId: string;
  readonly variantId: string;
  readonly warehouseId: string;
  readonly itemId: string;
  readonly onHand: number;
  readonly reserved: number;
}

interface SeededOrder {
  readonly tenantId: string;
  readonly orderId: string;
  readonly lines: readonly SeededLine[];
}

interface LineSpec {
  readonly onHand: number;
  readonly reserved: number;
  /** The order line's own quantity; default `max(reserved, 1)`. Set it to vary the reservation independently. */
  readonly orderQuantity?: number;
}

type ControllerBody = Record<string, unknown>;

/** Lets a test pause the producer's REAL transaction after its work ran (locks still held) and before its commit. */
interface ProducerHooks {
  beforeCommit?: (tx: TransactionClient) => Promise<void>;
}

/** One-shot hook between a producer transaction's last statement and its commit. Everything else is delegated. */
function hookingTransactions(inner: Database, hooks: ProducerHooks): Database {
  return new Proxy(inner, {
    get(target, property) {
      if (property === "$transaction") {
        return (work: unknown, options?: unknown) =>
          typeof work === "function"
            ? target.$transaction(async (tx) => {
                const result = await (work as (client: TransactionClient) => Promise<unknown>)(tx);
                const hook = hooks.beforeCommit;
                if (hook !== undefined) {
                  delete hooks.beforeCommit;
                  await hook(tx);
                }
                return result;
              }, options as never)
            : target.$transaction(work as never, options as never);
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function"
        ? (value as (...args: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/**
 * Seeding and read-back against ONE database, always through the production wiring. `serializer` is the one the
 * consumers deserialize with, so the real outbox rows a seeded dispatch writes are readable by them.
 */
function createKit(
  prisma: Database,
  serializer: EventSerializer,
  tracked: { tenants: Set<string>; messageIds: Set<string> },
  /** The client the PRODUCER wiring runs on (the enforcing, non-bypass one in the main suite). */
  enforced: Database = prisma,
) {
  const orderLines: OrderLinesPort = {
    // Read INSIDE the caller's (scoped, locked) transaction, like production's OrdersTxLinesAdapter.
    async linesOfInTx(orderRef, tenantId, tx): Promise<readonly OrderLineFact[] | null> {
      const client = tx as TransactionClient;
      const items = await client.orderItem.findMany({ where: { tenantId, orderId: orderRef } });
      if (items.length === 0) return null;
      return items.map((item) => ({
        orderItemRef: item.id,
        productRef: item.productRef,
        variantRef: item.variantRef,
        quantity: item.quantity,
      }));
    },
  };
  const inventory = wireInventory({ serializer, idGenerator: ids, clock, prisma });
  const fulfillment: FulfillmentController = wireFulfillment({
    serializer,
    idGenerator: ids,
    clock,
    prisma,
    orderLines,
    // Several fulfilments per order are the point of these fixtures (wave 3b-1b-2: flag on).
    partialFulfillmentEnabled: true,
  }).fulfillment;
  // The SAME production use cases the API runs for a dispatch (`MarkFulfillmentShipped`, `AdvanceFulfillment` + the
  // Orders-lock gate, the Prisma repository, `PrismaUnitOfWork`), but on the enforcing probe role with the tenant
  // scope initially unset: the gate's own scope-then-lock is what lets it see anything, exactly as in production.
  const producerHooks: ProducerHooks = {};
  const producer: FulfillmentController = wireFulfillment({
    serializer,
    idGenerator: ids,
    clock,
    prisma: hookingTransactions(enforced, producerHooks),
    orderLines,
    partialFulfillmentEnabled: true,
  }).fulfillment;

  const body = (response: { readonly status: number; readonly body: unknown }, status: number) => {
    if (response.status !== status) {
      throw new Error(
        `expected HTTP ${status}, got ${response.status}: ${JSON.stringify(response.body)}`,
      );
    }
    return response.body as ControllerBody;
  };

  /** An open order with one line per spec, its stock received and the order's quantity reserved (the production flow). */
  async function seedOrder(tenantId: string, specs: readonly LineSpec[]): Promise<SeededOrder> {
    tracked.tenants.add(tenantId);
    const orderId = crypto.randomUUID();
    await prisma.order.create({
      data: {
        id: orderId,
        tenantId,
        orderNumber: `T3C-${orderId.slice(0, 8)}`,
        customerRef: "customer-itest",
        currency: "EGP",
      },
    });
    await prisma.orderEvent.create({
      data: {
        id: crypto.randomUUID(),
        tenantId,
        orderId,
        type: "placed",
        occurredAt: new Date("2026-01-01T00:00:00.000Z"),
      },
    });
    await prisma.orderShippingAddress.create({
      data: {
        orderId,
        tenantId,
        line1: "1 Main",
        city: "Cairo",
        postalCode: "11511",
        country: "EG",
      },
    });
    const lines: SeededLine[] = [];
    for (const spec of specs) {
      const lineId = crypto.randomUUID();
      const productId = crypto.randomUUID();
      const variantId = crypto.randomUUID();
      const warehouseId = `wh-t3c-${crypto.randomUUID()}`;
      await prisma.orderItem.create({
        data: {
          id: lineId,
          tenantId,
          orderId,
          productRef: productId,
          name: "Item",
          unitPriceAmountMinor: 1000,
          quantity: spec.orderQuantity ?? Math.max(spec.reserved, 1),
          variantRef: variantId,
          sku: "SKU",
        },
      });
      const received = body(
        await inventory.inventory.receive({
          tenantId,
          productId,
          warehouseId,
          variantId,
          quantity: spec.onHand,
        }),
        200,
      );
      if (spec.reserved > 0) {
        body(
          await inventory.inventory.reserve({
            tenantId,
            productId,
            warehouseId,
            variantId,
            quantity: spec.reserved,
            reference: orderId,
          }),
          201,
        );
      }
      lines.push({
        lineId,
        productId,
        variantId,
        warehouseId,
        itemId: String(received["itemId"]),
        onHand: spec.onHand,
        reserved: spec.reserved,
      });
    }
    return { tenantId, orderId, lines };
  }

  /** A fulfilment (status `created`) for the picked lines, created through the production use case. */
  async function createFulfilment(
    order: SeededOrder,
    picks: readonly { readonly line: number; readonly quantity: number }[],
  ): Promise<string> {
    const items = picks.map((pick) => {
      const line = order.lines[pick.line];
      if (line === undefined) throw new Error("fixture: no such line");
      return {
        productRef: line.productId,
        quantity: pick.quantity,
        orderItemRef: line.lineId,
        variantRef: line.variantId,
      };
    });
    const created = body(
      await fulfillment.create({ tenantId: order.tenantId, orderRef: order.orderId, items }),
      201,
    );
    return String(created["fulfillmentOrderId"]);
  }

  /** The production manual hand-off: persists `shipment_dispatched`, stamps `dispatched_at`, writes the outbox events. */
  async function dispatch(order: SeededOrder, fulfillmentOrderId: string): Promise<void> {
    body(await fulfillment.markShipped({ tenantId: order.tenantId, fulfillmentOrderId }), 200);
  }

  /**
   * A fulfilment a carrier already labelled (`tracking_assigned`), reached through the production use cases
   * (`prepareForCarrier` walks reserve/pick/pack, `attachCarrierShipment` adds the label). Its dispatch edge is
   * the carrier-state one `AdvanceFulfillment` owns — NOT the manual `packing_completed` hand-off.
   */
  async function createCarrierFulfilment(
    order: SeededOrder,
    picks: readonly { readonly line: number; readonly quantity: number }[],
  ): Promise<string> {
    const id = await createFulfilment(order, picks);
    body(
      await fulfillment.prepareForCarrier({ tenantId: order.tenantId, fulfillmentOrderId: id }),
      200,
    );
    const labelled = body(
      await fulfillment.attachCarrierShipment({
        tenantId: order.tenantId,
        fulfillmentOrderId: id,
        carrier: "bosta",
        carrierShipmentId: `shipment-${id.slice(0, 8)}`,
        trackingNumber: `TRK-${id.slice(0, 8)}`,
      }),
      200,
    );
    if (labelled["status"] !== "tracking_assigned") {
      throw new Error(`fixture: expected tracking_assigned, got ${String(labelled["status"])}`);
    }
    return id;
  }

  async function dispatchedFulfilment(
    order: SeededOrder,
    picks: readonly { readonly line: number; readonly quantity: number }[],
  ): Promise<string> {
    const id = await createFulfilment(order, picks);
    await dispatch(order, id);
    tracked.messageIds.add(id);
    return id;
  }

  const setDispatchedAt = (tenantId: string, fulfillmentOrderId: string, at: Date | null) =>
    prisma.fulfillmentOrder.updateMany({
      where: { id: fulfillmentOrderId, tenantId },
      data: { dispatchedAt: at },
    });

  /** The cancelled event Orders appends (under the order lock) when an order is cancelled. */
  const cancelOrder = (order: SeededOrder) =>
    prisma.orderEvent.create({
      data: {
        id: crypto.randomUUID(),
        tenantId: order.tenantId,
        orderId: order.orderId,
        type: "cancelled",
        occurredAt: new Date(),
      },
    });

  function envelope<P>(
    type: string,
    aggregateType: string,
    aggregateId: string,
    tenantId: string,
    payload: P,
    messageId: string = crypto.randomUUID(),
  ): IntegrationEvent<P> {
    tracked.messageIds.add(messageId);
    return {
      messageId,
      type,
      eventVersion: 1,
      aggregateId,
      aggregateType,
      occurredAt: "2026-01-01T00:00:00.000Z",
      correlationId: "c",
      causationId: "c",
      tenantId,
      producer: "itest",
      payload,
      metadata: {},
    };
  }

  function messageOf(
    topic: string,
    key: string,
    event: IntegrationEvent<unknown>,
  ): IncomingMessage {
    const serialized = serializer.serialize(event);
    return {
      topic,
      key,
      value: serialized.data,
      headers: {
        type: serialized.type,
        eventVersion: String(serialized.eventVersion),
        contentType: serialized.contentType,
        tenantId: event.tenantId,
      },
    };
  }

  /** The live `fulfillment.order.shipment_dispatched` delivery for a fulfilment. */
  function dispatchMessage(
    order: SeededOrder,
    fulfillmentOrderId: string,
    options: {
      readonly messageId?: string;
      readonly tenantId?: string;
      readonly orderRef?: string;
    } = {},
  ): IncomingMessage {
    const tenantId = options.tenantId ?? order.tenantId;
    const event = envelope<DispatchedPayload>(
      "fulfillment.order.shipment_dispatched",
      "fulfillment_order",
      fulfillmentOrderId,
      tenantId,
      {
        orderRef: options.orderRef ?? order.orderId,
        fromStatus: "packing_completed",
        toStatus: "shipment_dispatched",
      },
      options.messageId,
    );
    return messageOf(DISPATCH_TOPIC, fulfillmentOrderId, event);
  }

  /** The live `orders.order.cancelled` delivery: no order id in the payload, the aggregate id IS the order id. */
  function cancelMessage(order: SeededOrder, messageId?: string): IncomingMessage {
    const event = envelope<CancelledPayload>(
      "orders.order.cancelled",
      "order",
      order.orderId,
      order.tenantId,
      {
        orderNumber: "N-1",
        customerRef: "customer-itest",
        fromStatus: "created",
        toStatus: "cancelled",
      },
      messageId,
    );
    return messageOf(CANCEL_TOPIC, order.orderId, event);
  }

  /** The real outbox row the manual hand-off wrote for the fulfilment's `shipment_dispatched` event. */
  async function dispatchOutboxRow(fulfillmentOrderId: string) {
    const row = await prisma.outboxEntry.findFirst({
      where: { key: fulfillmentOrderId, topic: DISPATCH_TOPIC },
    });
    if (row === null) throw new Error("fixture: the dispatch wrote no outbox row");
    return row;
  }

  /** A queued (pending) `orders.order.cancelled` outbox row, as Orders' cancellation leaves it. */
  async function queueCancellation(order: SeededOrder): Promise<string> {
    const messageId = crypto.randomUUID();
    const event = envelope<CancelledPayload>(
      "orders.order.cancelled",
      "order",
      order.orderId,
      order.tenantId,
      {
        orderNumber: "N-1",
        customerRef: "customer-itest",
        fromStatus: "created",
        toStatus: "cancelled",
      },
      messageId,
    );
    const serialized = serializer.serialize(event);
    await prisma.$transaction((tx) =>
      new PrismaOutboxStore(prisma).append(
        [
          {
            id: messageId,
            topic: CANCEL_TOPIC,
            key: order.orderId,
            contentType: serialized.contentType,
            payload: serialized.data,
            headers: {
              messageId,
              type: event.type,
              eventVersion: "1",
              contentType: serialized.contentType,
              correlationId: "c",
              causationId: "c",
              tenantId: order.tenantId,
              producer: "orders",
            },
            status: "pending",
            createdAt: new Date().toISOString(),
            publishedAt: null,
          },
        ],
        tx,
      ),
    );
    return messageId;
  }

  async function stockOf(order: SeededOrder, line = 0) {
    const seeded = order.lines[line];
    if (seeded === undefined) throw new Error("fixture: no such line");
    const [item, reservations, ledger] = await Promise.all([
      prisma.inventoryItem.findFirst({ where: { id: seeded.itemId, tenantId: order.tenantId } }),
      prisma.reservation.findMany({ where: { itemId: seeded.itemId, tenantId: order.tenantId } }),
      prisma.inventoryAdjustment.findMany({
        where: { itemId: seeded.itemId, tenantId: order.tenantId, kind: "order_shipment" },
      }),
    ]);
    return {
      onHand: item?.onHand ?? -1,
      reserved: item?.reserved ?? -1,
      available: (item?.onHand ?? 0) - (item?.reserved ?? 0),
      version: item?.version ?? -1,
      reservations,
      ledger,
    };
  }

  /**
   * On-hand / reserved of one seeded line, read from the tenant- and item-scoped inventory item ONLY, with an explicit
   * projection. Unlike `stockOf` it never touches `inventory_adjustments`: the schema-gating variants that DROP
   * `return_request_id` must not run a generated-model read of that table (the client selects every column, which would
   * fail on the very column the variant removed).
   */
  async function stockLevelOf(order: SeededOrder, line = 0) {
    const seeded = order.lines[line];
    if (seeded === undefined) throw new Error("fixture: no such line");
    const item = await prisma.inventoryItem.findFirst({
      where: { id: seeded.itemId, tenantId: order.tenantId },
      select: { onHand: true, reserved: true },
    });
    return { onHand: item?.onHand ?? -1, reserved: item?.reserved ?? -1 };
  }

  const ledgerOf = (tenantId: string, fulfillmentOrderId: string) =>
    prisma.inventoryAdjustment.findMany({
      where: { tenantId, kind: "order_shipment", fulfillmentOrderId },
    });

  const markers = (group: string, messageIds: readonly string[]) =>
    prisma.processedEvent.findMany({
      where: { consumerGroup: group, messageId: { in: [...messageIds] } },
      orderBy: { messageId: "asc" },
    });

  return {
    inventory,
    fulfillment,
    producer,
    producerHooks,
    seedOrder,
    createFulfilment,
    createCarrierFulfilment,
    dispatch,
    dispatchedFulfilment,
    setDispatchedAt,
    cancelOrder,
    dispatchMessage,
    cancelMessage,
    messageOf,
    envelope,
    dispatchOutboxRow,
    queueCancellation,
    stockOf,
    stockLevelOf,
    ledgerOf,
    markers,
  };
}

type Kit = ReturnType<typeof createKit>;

/** Wraps the real item repository so the Nth `save` of a run throws (after the earlier ones wrote). */
function failingItems(real: InventoryItemRepository, hooks: Hooks): InventoryItemRepository {
  const wrapped = Object.create(real) as InventoryItemRepository;
  let saves = 0;
  wrapped.save = async (item, tenantId, tx) => {
    saves += 1;
    if (hooks.failSaveNumber !== undefined && saves === hooks.failSaveNumber) {
      throw new Error("injected item save failure");
    }
    await real.save(item, tenantId, tx);
  };
  return wrapped;
}

describe.runIf(Boolean(databaseUrl))(
  "inventory shipment-commit consumers + reconciler (Postgres)",
  () => {
    // Seeding goes through the production use cases and several cases wait on real locks: Vitest's 5 s default is too short.
    vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
    let prisma: Database;
    let rls: Database;
    let kit: Kit;
    const serializer = new InMemoryEventSerializer();
    const tracked = { tenants: new Set<string>(), messageIds: new Set<string>() };
    const platformTenants = new Set<string>();
    const logs: LogLine[] = [];
    const logger = recordingLogger(logs);
    const newTenant = (): string => crypto.randomUUID();

    const warned = (message: string): LogLine[] =>
      logs.filter((line) => line.level === "warn" && line.message === message);
    const logged = (message: string): LogLine[] => logs.filter((line) => line.message === message);

    /** The production cleanup builder, or — with hooks — the same graph with the failure seams. */
    function buildCleanup(hooks?: Hooks): OrderStockCleanup {
      if (hooks === undefined) {
        return buildOrderStockCleanup({
          prisma: rls,
          serializer,
          idGenerator: ids,
          clock,
          logger,
        } as unknown as RuntimeCore);
      }
      const inventory = wireInventory({ serializer, idGenerator: ids, clock, prisma: rls });
      const fulfilments = wireFulfillment({ serializer, idGenerator: ids, clock, prisma: rls });
      const items = failingItems(inventory.inventoryItemRepository, hooks);
      const commit = new CommitFulfillmentStock({
        items,
        adjustments: inventory.adjustmentLog,
        tenantUnitOfWork: inventory.tenantUnitOfWork,
        idGenerator: ids,
        clock,
        newHistoryId: () => crypto.randomUUID(),
        lockOrder: async (tx, tenantId, orderRef) => {
          await lockOrderForStock(tx as TransactionClient, tenantId, orderRef);
        },
      });
      const release = new ReleaseOrderReservations({ items, idGenerator: ids, clock });
      const context = rootEventContext(ids);
      return new OrderStockCleanup({
        fulfilments: fulfilments.fulfillmentOrders,
        orders: new PrismaOrderRepository({
          prisma: rls,
          outbox: new OutboxWriter({
            store: new PrismaOutboxStore(rls),
            translator: new OrderEventTranslator(),
            serializer,
            clock,
            producer: "orders",
          }),
          context,
        }),
        ledger: inventory.adjustmentLog,
        commit: {
          executeIn: async (input, tx) => {
            const result = await commit.executeIn(input, tx);
            await hooks.afterCommit?.();
            return result;
          },
        },
        release,
        lockOrder: async (tx, tenantId, orderId) => {
          try {
            return await lockOrderForStock(tx as TransactionClient, tenantId, orderId, {
              ...(hooks.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: hooks.lockTimeoutMs }),
            });
          } catch (error) {
            hooks.onLockFailed?.();
            throw error;
          }
        },
        logger,
      });
    }

    function consumers(
      options: { hooks?: Hooks; maxAttempts?: number; cleanup?: OrderStockCleanup } = {},
    ) {
      const cleanup = options.cleanup ?? buildCleanup(options.hooks);
      const unitOfWork = new PrismaUnitOfWork(rls, LONG);
      const deadLetters = new InMemoryDeadLetterStore();
      const retryPolicy = new RetryPolicy({
        maxAttempts: options.maxAttempts ?? 1,
        baseDelayMs: 1,
        factor: 2,
        maxDelayMs: 1,
        jitter: () => 0,
      });
      const common = {
        serializer,
        deadLetters,
        retryPolicy,
        clock,
        logger,
        sleep: () => Promise.resolve(),
        unitOfWork,
      };
      const dispatchInbox = new InjectedInbox(
        new PrismaProcessedEventStore(prisma, INVENTORY_SHIPMENT_COMMIT_GROUP),
      );
      const cancelInbox = new InjectedInbox(
        new PrismaProcessedEventStore(prisma, INVENTORY_CANCEL_CLEANUP_GROUP),
      );
      return {
        cleanup,
        deadLetters,
        dispatchInbox,
        cancelInbox,
        dispatch: new EventConsumer<DispatchedPayload, TransactionClient>(
          new InventoryShipmentCommitHandler({ cleanup, logger }),
          { ...common, processedEvents: dispatchInbox },
        ),
        cancel: new EventConsumer<CancelledPayload, TransactionClient>(
          new InventoryCancelCleanupHandler({ cleanup, logger }),
          { ...common, processedEvents: cancelInbox },
        ),
      };
    }

    /** A held order lock (the Orders-side transaction of a cancellation or dispatch), released on demand. */
    function holdOrderLock(
      order: SeededOrder,
      whileHeld?: (tx: TransactionClient) => Promise<void>,
    ) {
      const release = deferred();
      const holding = deferred<number>();
      const holder = runWithRlsRoleUnscoped(
        prisma,
        RLS_TABLES,
        async (tx) => {
          await lockOrderForStock(tx, order.tenantId, order.orderId);
          const rows = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid()::int AS pid`;
          holding.resolve(rows[0]?.pid ?? -1);
          await release.promise;
          if (whileHeld !== undefined) await whileHeld(tx);
        },
        LONG,
      );
      return {
        release: release.resolve,
        holder,
        /** Resolves with the holder's backend pid once it holds the lock. */
        ready: Promise.race([holding.promise, holder.then(() => -1)]),
      };
    }

    /**
     * Waits until at least `count` backends are blocked behind `holderPid` — directly, or queued behind another waiter
     * (a row lock is granted in request order, so the second waiter waits for the first, not for the holder).
     */
    async function untilBlocked(holderPid: number, count: number): Promise<void> {
      await vi.waitFor(
        async () => {
          const rows = await prisma.$queryRaw<{ n: number | bigint }[]>`
          WITH RECURSIVE chain(pid) AS (
            SELECT a.pid FROM pg_stat_activity a WHERE ${holderPid}::int = ANY (pg_blocking_pids(a.pid))
            UNION
            SELECT a.pid FROM pg_stat_activity a JOIN chain c ON c.pid = ANY (pg_blocking_pids(a.pid))
          )
          SELECT count(*) AS n FROM chain`;
          expect(Number(rows[0]?.n)).toBeGreaterThanOrEqual(count);
        },
        { timeout: 15_000, interval: 25 },
      );
    }

    /** Orders' own cancellation transaction: the order lock, then the `cancelled` event, as the non-bypass role. */
    function orderCancellationTx(order: SeededOrder): Promise<void> {
      return runWithRlsRoleUnscoped(
        prisma,
        RLS_TABLES,
        async (tx) => {
          await lockOrderForStock(tx, order.tenantId, order.orderId);
          await tx.orderEvent.create({
            data: {
              id: crypto.randomUUID(),
              tenantId: order.tenantId,
              orderId: order.orderId,
              type: "cancelled",
              occurredAt: new Date(),
            },
          });
        },
        LONG,
      );
    }

    function reconciler(options: {
      mode?: "single" | "multi";
      platformTenantId: string;
      cleanup?: Pick<OrderStockCleanup, "commitDispatchedById">;
      readDirectory?: Parameters<typeof buildShipmentCommitReconciler>[1]["readDirectory"];
    }) {
      return buildShipmentCommitReconciler(
        {
          prisma: rls,
          platformTenantId: options.platformTenantId,
          logger,
          clock,
          config: { TENANT_MODE: options.mode ?? "single" },
        },
        {
          cleanup: options.cleanup ?? buildCleanup(),
          ...(options.readDirectory === undefined ? {} : { readDirectory: options.readDirectory }),
        },
      );
    }

    async function addDirectoryTenants(
      platformTenantId: string,
      entries: readonly { readonly id: string; readonly status?: string }[],
    ): Promise<void> {
      platformTenants.add(platformTenantId);
      await prisma.tenant.createMany({
        data: entries.map((entry, index) => ({
          id: entry.id,
          tenantId: platformTenantId,
          slug: `t3c-${index}-${entry.id.slice(0, 8)}`,
          name: `T3C ${entry.id.slice(0, 8)}`,
          status: entry.status ?? "active",
          isolationTier: "pooled",
          updatedAt: new Date(),
        })),
      });
    }

    beforeAll(async () => {
      prisma = createTestPrismaClient(databaseUrl);
      await ensureRlsProbeRole(prisma, RLS_TABLES);
      rls = enforcing(prisma);
      kit = createKit(prisma, serializer, tracked, rls);
    });

    beforeEach(() => {
      expect.hasAssertions();
      logs.length = 0;
    });

    afterAll(async () => {
      const tenants = [...tracked.tenants];
      const messageIds = [...tracked.messageIds];
      await prisma.inventoryAdjustment.deleteMany({ where: { tenantId: { in: tenants } } });
      await prisma.reservation.deleteMany({ where: { tenantId: { in: tenants } } });
      await prisma.inventoryItem.deleteMany({ where: { tenantId: { in: tenants } } });
      await prisma.outboxEntry.deleteMany({ where: { tenantId: { in: tenants } } });
      await prisma.fulfillmentAttempt.deleteMany({ where: { tenantId: { in: tenants } } });
      await prisma.fulfillmentOrder.deleteMany({ where: { tenantId: { in: tenants } } });
      await prisma.orderEvent.deleteMany({ where: { tenantId: { in: tenants } } });
      await prisma.orderItem.deleteMany({ where: { tenantId: { in: tenants } } });
      await prisma.orderShippingAddress.deleteMany({ where: { tenantId: { in: tenants } } });
      await prisma.order.deleteMany({ where: { tenantId: { in: tenants } } });
      await prisma.tenant.deleteMany({ where: { tenantId: { in: [...platformTenants] } } });
      await prisma.processedEvent.deleteMany({
        where: {
          consumerGroup: {
            in: [
              INVENTORY_SHIPMENT_COMMIT_GROUP,
              INVENTORY_CANCEL_CLEANUP_GROUP,
              SHIPMENT_COMMIT_RECONCILE_GROUP,
            ],
          },
          messageId: { in: messageIds },
        },
      });
      await prisma.$disconnect();
    });

    // ---------------------------------------------------------------------------------------------------------------
    // Dispatch consumer
    // ---------------------------------------------------------------------------------------------------------------

    it("(1) concurrent delivery of ONE message id: one ledger row, one decrement, one marker", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 3 }]);
      const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers();
      const messageId = crypto.randomUUID();
      const delivery = kit.dispatchMessage(order, id, { messageId });

      await Promise.all([set.dispatch.consume(delivery), set.dispatch.consume(delivery)]);

      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
      expect(stock.ledger).toHaveLength(1);
      expect(stock.ledger[0]).toMatchObject({
        kind: "order_shipment",
        delta: -3,
        fulfillmentOrderId: id,
        orderRef: order.orderId,
      });
      expect(await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [messageId])).toHaveLength(1);
      expect(set.deadLetters.snapshot()).toEqual([]);
    });

    it("(2) different message ids for the same fulfilment, concurrent: one commit, two markers", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 3 }]);
      const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers();
      const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];

      await Promise.all([
        set.dispatch.consume(kit.dispatchMessage(order, id, { messageId: first })),
        set.dispatch.consume(kit.dispatchMessage(order, id, { messageId: second })),
      ]);

      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
      expect(stock.ledger).toHaveLength(1);
      expect(
        (await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [first, second]))
          .map((m) => m.messageId)
          .sort(),
      ).toEqual([first, second].sort());
      expect(set.deadLetters.snapshot()).toEqual([]);
    });

    it("(3) two fulfilments of one order sharing a stock row, concurrent: decrement bounded by the reservation, both claims accounted, no DLQ", async () => {
      // The order holds 6 units (creation refuses more), only 5 of them reserved: the second claim falls short.
      const order = await kit.seedOrder(newTenant(), [
        { onHand: 10, reserved: 5, orderQuantity: 6 },
      ]);
      const one = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const two = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers({ maxAttempts: 3 });

      await Promise.all([
        set.dispatch.consume(kit.dispatchMessage(order, one)),
        set.dispatch.consume(kit.dispatchMessage(order, two)),
      ]);

      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 5, reserved: 0 });
      expect(stock.ledger.map((row) => row.delta).sort((a, b) => a - b)).toEqual([-3, -2]);
      expect(new Set(stock.ledger.map((row) => row.fulfillmentOrderId))).toEqual(
        new Set([one, two]),
      );
      expect(set.deadLetters.snapshot()).toEqual([]);
      // the shortfall of the second claim is reported, not swallowed
      expect(warned("inventory.shipment_commit.shortfall")).toHaveLength(1);
    });

    it("(4) a commit failure rolls the marker and every write back; the retry commits once", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 3 }]);
      const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const hooks: Hooks = {
        afterCommit: () => {
          throw new Error("injected failure after the commit's writes");
        },
      };
      const set = consumers({ hooks });
      const messageId = crypto.randomUUID();
      const delivery = kit.dispatchMessage(order, id, { messageId });

      await set.dispatch.consume(delivery);

      expect(set.deadLetters.snapshot().map((entry) => entry.error)).toEqual([
        "injected failure after the commit's writes",
      ]);
      const failed = await kit.stockOf(order);
      expect(failed).toMatchObject({ onHand: 10, reserved: 3 });
      expect(failed.ledger).toEqual([]);
      expect(failed.reservations).toHaveLength(1);
      expect(await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [messageId])).toEqual([]);

      delete hooks.afterCommit;
      await set.dispatch.consume(delivery);

      const retried = await kit.stockOf(order);
      expect(retried).toMatchObject({ onHand: 7, reserved: 0 });
      expect(retried.ledger).toHaveLength(1);
      expect(await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [messageId])).toHaveLength(1);
    });

    it("(5) an inbox failure AFTER the stock, reservation, ledger and outbox writes rolls them ALL back; the retry commits once", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 3 }]);
      const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const itemId = order.lines[0]?.itemId ?? "";
      const set = consumers();
      const messageId = crypto.randomUUID();
      const delivery = kit.dispatchMessage(order, id, { messageId });
      // The baseline is read BEFORE the failing consume: a failed transaction that leaked a version bump (or any
      // other write) would differ from it; comparing the database with a second read of itself could not.
      const baseline = await kit.stockOf(order);
      const outboxBefore = await prisma.outboxEntry.count({ where: { key: itemId } });
      set.dispatchInbox.failRecord = true;

      await set.dispatch.consume(delivery);

      expect(set.deadLetters.snapshot().map((entry) => entry.error)).toEqual([
        "injected inbox failure",
      ]);
      const failed = await kit.stockOf(order);
      expect(failed).toMatchObject({
        onHand: 10,
        reserved: 3,
        version: baseline.version,
      });
      expect(failed.ledger).toEqual([]);
      expect(failed.reservations).toHaveLength(1);
      expect(await prisma.outboxEntry.count({ where: { key: itemId } })).toBe(outboxBefore);
      expect(await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [messageId])).toEqual([]);

      set.dispatchInbox.failRecord = false;
      await set.dispatch.consume(delivery);

      const retried = await kit.stockOf(order);
      expect(retried).toMatchObject({ onHand: 7, reserved: 0 });
      expect(retried.version).toBeGreaterThan(baseline.version);
      expect(retried.ledger).toHaveLength(1);
      expect(await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [messageId])).toHaveLength(1);
      expect(await prisma.outboxEntry.count({ where: { key: itemId } })).toBeGreaterThan(
        outboxBefore,
      );
    });

    it("(6) a failure on the SECOND item's write rolls the first item's stock, reservation and ledger row back", async () => {
      const order = await kit.seedOrder(newTenant(), [
        { onHand: 10, reserved: 2 },
        { onHand: 10, reserved: 2 },
      ]);
      const id = await kit.dispatchedFulfilment(order, [
        { line: 0, quantity: 2 },
        { line: 1, quantity: 2 },
      ]);
      const hooks: Hooks = { failSaveNumber: 2 };
      const set = consumers({ hooks });
      const delivery = kit.dispatchMessage(order, id);

      await set.dispatch.consume(delivery);

      expect(set.deadLetters.snapshot().map((entry) => entry.error)).toEqual([
        "injected item save failure",
      ]);
      for (const line of [0, 1]) {
        const after = await kit.stockOf(order, line);
        expect(after).toMatchObject({ onHand: 10, reserved: 2 });
        expect(after.ledger).toEqual([]);
      }

      delete hooks.failSaveNumber;
      await set.dispatch.consume(delivery);

      for (const line of [0, 1]) {
        const after = await kit.stockOf(order, line);
        expect(after).toMatchObject({ onHand: 8, reserved: 0 });
        expect(after.ledger).toHaveLength(1);
      }
    });

    it("(7) a replay after success changes nothing: the same id is skipped, a new id for the same fulfilment is already_committed", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 3 }]);
      const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers();
      const delivery = kit.dispatchMessage(order, id);
      await set.dispatch.consume(delivery);
      const after = await kit.stockOf(order);

      await set.dispatch.consume(delivery);
      await set.dispatch.consume(kit.dispatchMessage(order, id));

      const replayed = await kit.stockOf(order);
      expect(replayed).toMatchObject({ onHand: 7, reserved: 0, version: after.version });
      expect(replayed.ledger).toHaveLength(1);
      expect(logged("inventory.shipment_commit.duplicate")).toHaveLength(1);
      expect(set.deadLetters.snapshot()).toEqual([]);
    });

    it("(8) a lost inbox race is not dead-lettered and decrements once", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 3 }]);
      const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers();
      const delivery = kit.dispatchMessage(order, id);
      await set.dispatch.consume(delivery);

      // A redelivery of the SAME message that passed the pre-check before the winner committed.
      set.dispatchInbox.hideExisting = true;
      await set.dispatch.consume(delivery);

      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
      expect(stock.ledger).toHaveLength(1);
      expect(set.deadLetters.snapshot()).toEqual([]);
      expect(warned("integration event was concurrently processed twice")).toHaveLength(1);
      expect(logs.filter((line) => line.level === "error")).toEqual([]);
    });

    it("(9) tenant isolation: tenant A's message for tenant B's fulfilment is fulfilment_not_found and B is untouched; a missing envelope tenant throws", async () => {
      const tenantA = newTenant();
      const tenantB = newTenant();
      const orderA = await kit.seedOrder(tenantA, [{ onHand: 10, reserved: 3 }]);
      const orderB = await kit.seedOrder(tenantB, [{ onHand: 10, reserved: 3 }]);
      const idA = await kit.dispatchedFulfilment(orderA, [{ line: 0, quantity: 3 }]);
      const idB = await kit.dispatchedFulfilment(orderB, [{ line: 0, quantity: 3 }]);
      const set = consumers();

      // A names B's fulfilment id (and B's order) under A's envelope.
      await set.dispatch.consume(kit.dispatchMessage(orderB, idB, { tenantId: tenantA }));

      expect(warned("inventory.shipment_commit.fulfilment_not_found")).toHaveLength(1);
      expect(await kit.stockOf(orderB)).toMatchObject({ onHand: 10, reserved: 3 });
      expect((await kit.stockOf(orderB)).ledger).toEqual([]);
      expect((await kit.stockOf(orderA)).ledger).toEqual([]);

      // No envelope tenant: nothing is read, the message is dead-lettered.
      await set.dispatch.consume(kit.dispatchMessage(orderA, idA, { tenantId: "" }));
      expect(set.deadLetters.snapshot()).toHaveLength(1);
      expect(set.deadLetters.snapshot()[0]?.error).toMatch(/tenant/i);
      expect((await kit.stockOf(orderA)).ledger).toEqual([]);

      // The enforcing role sees only its own tenant's ledger rows.
      await set.dispatch.consume(kit.dispatchMessage(orderA, idA));
      await set.dispatch.consume(kit.dispatchMessage(orderB, idB));
      const ledgerSeenBy = (tenantId: string) =>
        runWithRlsEnforced(prisma, tenantId, RLS_TABLES, (tx) =>
          tx.inventoryAdjustment.findMany({ where: { kind: "order_shipment" } }),
        );
      const seenByA = await ledgerSeenBy(tenantA);
      const seenByB = await ledgerSeenBy(tenantB);
      expect(new Set(seenByA.map((row) => row.tenantId))).toEqual(new Set([tenantA]));
      expect(new Set(seenByB.map((row) => row.tenantId))).toEqual(new Set([tenantB]));
      expect(seenByA.map((row) => row.fulfillmentOrderId)).toContain(idA);
      expect(seenByA.map((row) => row.fulfillmentOrderId)).not.toContain(idB);
    });

    it("(10) a pre-cutover fulfilment (dispatched_at NULL) is acknowledged with a warning and has zero effect", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 3 }]);
      const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      await kit.setDispatchedAt(order.tenantId, id, null);
      const set = consumers();
      const delivery = kit.dispatchMessage(order, id);
      const messageId = crypto.randomUUID();

      await set.dispatch.consume(kit.dispatchMessage(order, id, { messageId }));

      expect(warned("inventory.shipment_commit.pre_cutover")).toHaveLength(1);
      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 10, reserved: 3 });
      expect(stock.ledger).toEqual([]);
      expect(await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [messageId])).toHaveLength(1);
      expect(set.deadLetters.snapshot()).toEqual([]);
      expect(delivery.topic).toBe(DISPATCH_TOPIC);
    });

    it("(11) a payload order mismatch is acknowledged with a warning and has zero effect", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 3 }]);
      const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers();
      const messageId = crypto.randomUUID();

      await set.dispatch.consume(
        kit.dispatchMessage(order, id, { messageId, orderRef: crypto.randomUUID() }),
      );

      expect(warned("inventory.shipment_commit.order_mismatch")).toHaveLength(1);
      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 10, reserved: 3 });
      expect(stock.ledger).toEqual([]);
      expect(await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [messageId])).toHaveLength(1);
    });

    // ---------------------------------------------------------------------------------------------------------------
    // Grouped source entries (Sol 3 #5): ONE persisted fulfilment, two entries of the SAME order line / stock row
    // ---------------------------------------------------------------------------------------------------------------

    describe("(28) one fulfilment, two entries (2 + 3) of the same order line, one stock row", () => {
      // The order line's quantity is 5 in BOTH fixtures, so fulfilment creation never refuses the 2 + 3 allocation;
      // only the INVENTORY reservation varies (5 = enough, 4 = one unit short).
      const SCENARIOS = [
        { name: "28a", reserved: 5, shipped: 5, onHand: 5, shortfallUnits: 0 },
        { name: "28b", reserved: 4, shipped: 4, onHand: 6, shortfallUnits: 1 },
      ] as const;

      for (const scenario of SCENARIOS) {
        it(`(${scenario.name}) reservation ${scenario.reserved}: ONE −${scenario.shipped} ledger row, on hand ${scenario.onHand}, reserved 0, one marker; a replay and a new message id change nothing`, async () => {
          const order = await kit.seedOrder(newTenant(), [
            { onHand: 10, reserved: scenario.reserved, orderQuantity: 5 },
          ]);
          const id = await kit.createFulfilment(order, [
            { line: 0, quantity: 2 },
            { line: 0, quantity: 3 },
          ]);
          // Creation now sums duplicate entries of a line into ONE canonical entry (wave 3b-1b-2)...
          const summed = await prisma.fulfillmentOrder.findUnique({ where: { id } });
          expect(summed?.items).toEqual([
            expect.objectContaining({ orderItemRef: order.lines[0]?.lineId, quantity: 5 }),
          ]);
          // ...so the grouped-source case is seeded as what OLD code persisted: two entries of ONE line.
          const [canonical] = summed?.items as { quantity: number }[];
          await prisma.fulfillmentOrder.update({
            where: { id },
            data: {
              items: [
                { ...canonical, quantity: 2 },
                { ...canonical, quantity: 3 },
              ],
            },
          });
          await kit.dispatch(order, id);
          tracked.messageIds.add(id);
          const persisted = await prisma.fulfillmentOrder.findUnique({ where: { id } });
          expect((persisted?.items as unknown[]).length).toBe(2); // two persisted source entries, one order line
          const set = consumers();
          const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];

          await set.dispatch.consume(kit.dispatchMessage(order, id, { messageId: first }));

          const stock = await kit.stockOf(order);
          expect(stock).toMatchObject({ onHand: scenario.onHand, reserved: 0 });
          expect(stock.ledger).toHaveLength(1);
          expect(stock.ledger[0]).toMatchObject({
            kind: "order_shipment",
            delta: -scenario.shipped,
            fulfillmentOrderId: id,
            orderRef: order.orderId,
          });
          expect(await kit.ledgerOf(order.tenantId, id)).toHaveLength(1);
          expect(await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [first])).toHaveLength(1);
          // no duplicate-line refusal, no dead letter, no error
          expect(set.deadLetters.snapshot()).toEqual([]);
          expect(logs.filter((line) => line.level === "error")).toEqual([]);
          const shortfall = warned("inventory.shipment_commit.shortfall");
          const shortfallUnits = shortfall.reduce(
            (sum, line) =>
              sum + Number(line.fields["requested"]) - Number(line.fields["committed"]),
            0,
          );
          expect(shortfallUnits).toBe(scenario.shortfallUnits);
          expect(shortfall.length > 0).toBe(scenario.shortfallUnits > 0);

          // the SAME event again (inbox skip) and a DIFFERENT event id for the same fulfilment (already committed)
          await set.dispatch.consume(kit.dispatchMessage(order, id, { messageId: first }));
          await set.dispatch.consume(kit.dispatchMessage(order, id, { messageId: second }));

          const replayed = await kit.stockOf(order);
          expect(replayed).toMatchObject({
            onHand: scenario.onHand,
            reserved: 0,
            version: stock.version,
          });
          expect(replayed.ledger).toHaveLength(1);
          expect(warned("inventory.shipment_commit.shortfall")).toHaveLength(shortfall.length);
          expect(logged("inventory.shipment_commit.duplicate")).toHaveLength(1); // only the new id reached the coordinator
          expect(
            (await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [first, second]))
              .map((marker) => marker.messageId)
              .sort(),
          ).toEqual([first, second].sort());
          expect(set.deadLetters.snapshot()).toEqual([]);
        });
      }
    });

    // ---------------------------------------------------------------------------------------------------------------
    // Cancel consumer / races (R7)
    // ---------------------------------------------------------------------------------------------------------------

    it("(12) persisted dispatch, worker withheld: the cancel cleanup runs first, then the delayed dispatch delivery — On hand falls once and Available gains no shipped units", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
      const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers();
      const availableBefore = (await kit.stockOf(order)).available;
      await kit.cancelOrder(order);

      await set.cancel.consume(kit.cancelMessage(order));
      const afterCancel = await kit.stockOf(order);
      await set.dispatch.consume(kit.dispatchMessage(order, id));

      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
      expect(stock.ledger).toHaveLength(1);
      // the 2 released units are the only thing Available gained; the 3 shipped units never came back
      expect(stock.available).toBe(availableBefore + 2);
      expect(afterCancel).toMatchObject({ onHand: 7, reserved: 0 });
      expect(stock.version).toBe(afterCancel.version);
      expect(set.deadLetters.snapshot()).toEqual([]);
    });

    it("(13) the inverse order (dispatch first, cancel second) ends in the same state", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
      const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers();
      const availableBefore = (await kit.stockOf(order)).available;
      await kit.cancelOrder(order);

      await set.dispatch.consume(kit.dispatchMessage(order, id));
      await set.cancel.consume(kit.cancelMessage(order));

      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
      expect(stock.ledger).toHaveLength(1);
      expect(stock.available).toBe(availableBefore + 2);
      expect(set.deadLetters.snapshot()).toEqual([]);
    });

    it("(14) a partial commit (reservation 5, shipped 3): the cancel releases only the remaining 2", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
      const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers();
      await set.dispatch.consume(kit.dispatchMessage(order, id));
      expect(await kit.stockOf(order)).toMatchObject({ onHand: 7, reserved: 2 });
      await kit.cancelOrder(order);

      await set.cancel.consume(kit.cancelMessage(order));

      expect(await kit.stockOf(order)).toMatchObject({ onHand: 7, reserved: 0 });
      const settled = logged("inventory.cancel_cleanup.settled")[0];
      expect(settled?.fields).toMatchObject({ released: 1, units: 2 });
    });

    it("(15) duplicate cancellation messages (distinct ids) are idempotent", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
      await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers();
      const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
      await kit.cancelOrder(order);

      await set.cancel.consume(kit.cancelMessage(order, first));
      const after = await kit.stockOf(order);
      await set.cancel.consume(kit.cancelMessage(order, second));

      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 7, reserved: 0, version: after.version });
      expect(stock.ledger).toHaveLength(1);
      expect(
        (await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [first, second]))
          .map((m) => m.messageId)
          .sort(),
      ).toEqual([first, second].sort());
      expect(set.deadLetters.snapshot()).toEqual([]);
    });

    it("(16) a forced commit failure leaves no release and no marker; the retry then succeeds", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
      await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const hooks: Hooks = {
        afterCommit: () => {
          throw new Error("injected failure after the commit");
        },
      };
      const set = consumers({ hooks });
      const messageId = crypto.randomUUID();
      await kit.cancelOrder(order);

      await set.cancel.consume(kit.cancelMessage(order, messageId));

      expect(set.deadLetters.snapshot().map((entry) => entry.error)).toEqual([
        "injected failure after the commit",
      ]);
      const failed = await kit.stockOf(order);
      expect(failed).toMatchObject({ onHand: 10, reserved: 5 });
      expect(failed.ledger).toEqual([]);
      expect(failed.reservations).toHaveLength(1);
      expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [messageId])).toEqual([]);

      delete hooks.afterCommit;
      await set.cancel.consume(kit.cancelMessage(order, messageId));

      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
      expect(stock.ledger).toHaveLength(1);
      expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [messageId])).toHaveLength(1);
    });

    it("(17) a synchronous commit that already succeeded: the cancel consumer only releases the remainder", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
      const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers();
      // The synchronous cancellation adapter's path: the coordinator in its own committed tenant transaction.
      const outcome = await new PrismaUnitOfWork(rls, LONG).run(async (tx) => {
        await setTenantScope(tx, order.tenantId);
        return set.cleanup.commitDispatchedById(order.tenantId, id, tx);
      });
      expect("result" in outcome && outcome.result.rows.length).toBe(1);
      await kit.cancelOrder(order);

      await set.cancel.consume(kit.cancelMessage(order));

      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
      expect(stock.ledger).toHaveLength(1);
      expect(logged("inventory.cancel_cleanup.settled")[0]?.fields).toMatchObject({ units: 2 });
    });

    // Wave 3b-1b-2 / T2-B (R11/R12): partial-quantity fulfilment end to end on the real stock rows. Inventory itself is
    // unchanged (D6): one ledger row per (fulfilment, stock row) and a commit-before-release cancellation.
    it("(28) 2-of-5 then 3-of-5 dispatched, in either order, and replayed: one ledger row per fulfilment, On hand falls by exactly 5, no double decrement", async () => {
      for (const picks of [
        [2, 3],
        [3, 2],
      ] as const) {
        const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
        const first = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: picks[0] }]);
        const second = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: picks[1] }]);
        const set = consumers();
        const [firstMessage, secondMessage] = [crypto.randomUUID(), crypto.randomUUID()];

        await set.dispatch.consume(kit.dispatchMessage(order, first, { messageId: firstMessage }));
        expect(await kit.stockOf(order)).toMatchObject({
          onHand: 10 - picks[0],
          reserved: 5 - picks[0],
        });
        await set.dispatch.consume(
          kit.dispatchMessage(order, second, { messageId: secondMessage }),
        );

        const settled = await kit.stockOf(order);
        expect(settled).toMatchObject({ onHand: 5, reserved: 0 });
        expect(settled.ledger.map((row) => row.delta).sort((a, b) => a - b)).toEqual(
          [-3, -2].sort((a, b) => a - b),
        );
        expect(await kit.ledgerOf(order.tenantId, first)).toHaveLength(1);
        expect(await kit.ledgerOf(order.tenantId, second)).toHaveLength(1);

        // Replay of each: the SAME message id (inbox skip) and a FRESH id for the same fulfilment (already committed).
        await set.dispatch.consume(kit.dispatchMessage(order, first, { messageId: firstMessage }));
        await set.dispatch.consume(
          kit.dispatchMessage(order, first, { messageId: crypto.randomUUID() }),
        );
        await set.dispatch.consume(
          kit.dispatchMessage(order, second, { messageId: secondMessage }),
        );
        await set.dispatch.consume(
          kit.dispatchMessage(order, second, { messageId: crypto.randomUUID() }),
        );

        const replayed = await kit.stockOf(order);
        expect(replayed).toMatchObject({ onHand: 5, reserved: 0, version: settled.version });
        expect(replayed.ledger).toHaveLength(2);
        expect(await kit.ledgerOf(order.tenantId, first)).toHaveLength(1);
        expect(await kit.ledgerOf(order.tenantId, second)).toHaveLength(1);
        expect(set.deadLetters.snapshot()).toEqual([]);
      }
      expect(warned("inventory.shipment_commit.shortfall")).toEqual([]);
    });

    it("(29) a cancellation after ONLY the first partial committed releases exactly the unshipped remainder (3) without a double decrement", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
      const first = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 2 }]);
      await kit.createFulfilment(order, [{ line: 0, quantity: 3 }]); // allocated, never dispatched
      const set = consumers();
      await set.dispatch.consume(kit.dispatchMessage(order, first));
      expect(await kit.stockOf(order)).toMatchObject({ onHand: 8, reserved: 3 });
      await kit.cancelOrder(order);

      await set.cancel.consume(kit.cancelMessage(order));

      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 8, reserved: 0 });
      expect(stock.ledger).toHaveLength(1);
      expect(stock.ledger[0]).toMatchObject({ delta: -2, fulfillmentOrderId: first });
      expect(logged("inventory.cancel_cleanup.settled")[0]?.fields).toMatchObject({
        released: 1,
        units: 3,
      });
      // A duplicate cancellation (distinct id) and a replay of the first dispatch change nothing at all.
      await set.cancel.consume(kit.cancelMessage(order, crypto.randomUUID()));
      await set.dispatch.consume(
        kit.dispatchMessage(order, first, { messageId: crypto.randomUUID() }),
      );
      const after = await kit.stockOf(order);
      expect(after).toMatchObject({ onHand: 8, reserved: 0, version: stock.version });
      expect(after.ledger).toHaveLength(1);
      expect(set.deadLetters.snapshot()).toEqual([]);
    });

    it("(30) the cancel cleanup running BEFORE the first partial's delayed dispatch: it commits the proven 2 shipped units, releases the remaining 3, and the late dispatch changes nothing", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
      const first = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 2 }]);
      await kit.createFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers();
      await kit.cancelOrder(order);

      await set.cancel.consume(kit.cancelMessage(order));
      const afterCancel = await kit.stockOf(order);
      await set.dispatch.consume(kit.dispatchMessage(order, first));

      expect(afterCancel).toMatchObject({ onHand: 8, reserved: 0 });
      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 8, reserved: 0, version: afterCancel.version });
      expect(stock.ledger).toHaveLength(1);
      expect(stock.ledger[0]).toMatchObject({ delta: -2, fulfillmentOrderId: first });
      expect(set.deadLetters.snapshot()).toEqual([]);
    });

    it("(31) both partials dispatched but the worker withheld: the cancel cleanup commits BOTH (2 and 3), releases nothing, and the late dispatches change nothing", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
      const first = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 2 }]);
      const second = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers();
      await kit.cancelOrder(order);

      await set.cancel.consume(kit.cancelMessage(order));
      const afterCancel = await kit.stockOf(order);
      await set.dispatch.consume(kit.dispatchMessage(order, first));
      await set.dispatch.consume(kit.dispatchMessage(order, second));

      expect(afterCancel).toMatchObject({ onHand: 5, reserved: 0 });
      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 5, reserved: 0, version: afterCancel.version });
      expect(stock.ledger.map((row) => row.delta).sort((a, b) => a - b)).toEqual([-3, -2]);
      expect(await kit.ledgerOf(order.tenantId, first)).toHaveLength(1);
      expect(await kit.ledgerOf(order.tenantId, second)).toHaveLength(1);
      expect(set.deadLetters.snapshot()).toEqual([]);
    });

    describe("cancel / lock races (S4, real lockOrderForStock)", () => {
      it("(12a) the reconciler and the live dispatch consumer on one fulfilment, concurrent: one ledger row, one decrement; the loser is a no-op", async () => {
        const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 3 }]);
        const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
        const set = consumers();
        const held = holdOrderLock(order);
        const holderPid = await held.ready;

        const live = set.dispatch.consume(kit.dispatchMessage(order, id));
        const sweep = reconciler({ platformTenantId: order.tenantId }).tick();
        await untilBlocked(holderPid, 2);
        held.release();
        await held.holder;
        const [, report] = await Promise.all([live, sweep]);

        const stock = await kit.stockOf(order);
        expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
        expect(stock.ledger).toHaveLength(1);
        expect(report.attempted).toBe(1);
        // exactly one of the two committed; the reconciler either committed or lost to the consumer
        expect(report.committed + report.noop).toBe(1);
        expect(set.deadLetters.snapshot()).toEqual([]);
      });

      it("(12b) the reconciler and the cleanup, BOTH orders: exactly one decrement and shipped units never return to Available", async () => {
        for (const reconcilerFirst of [true, false]) {
          const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
          await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
          const set = consumers();
          const availableBefore = (await kit.stockOf(order)).available;
          await kit.cancelOrder(order);
          const sweep = () => reconciler({ platformTenantId: order.tenantId }).tick();

          if (reconcilerFirst) {
            expect((await sweep()).committed).toBe(1);
            await set.cancel.consume(kit.cancelMessage(order));
          } else {
            await set.cancel.consume(kit.cancelMessage(order));
            expect((await sweep()).attempted).toBe(0); // the ledger row already takes it out of the candidate set
          }

          const stock = await kit.stockOf(order);
          expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
          expect(stock.ledger).toHaveLength(1);
          expect(stock.available).toBe(availableBefore + 2);
          expect(set.deadLetters.snapshot()).toEqual([]);
        }
      });

      // Both dispatch-persisting producers, each the REAL use case + Orders-lock gate + Prisma repository + unit of
      // work running on the enforcing (non-bypass) role with the tenant scope initially unset. They have separate
      // entry/eligibility logic: the manual hand-off leaves `packing_completed`-or-earlier, `AdvanceFulfillment`
      // takes the carrier edge `tracking_assigned -> shipment_dispatched` (the generic `packing_completed` edge stays
      // refused there and is not driven by this test).
      const DISPATCH_PRODUCERS = [
        {
          name: "12c",
          label: "manual MarkFulfillmentShipped (packing-or-earlier hand-off)",
          seed: (order: SeededOrder) => kit.createFulfilment(order, [{ line: 0, quantity: 3 }]),
          run: (order: SeededOrder, id: string) =>
            kit.producer.markShipped({ tenantId: order.tenantId, fulfillmentOrderId: id }),
        },
        {
          name: "12c-carrier",
          label: "real AdvanceFulfillment (carrier tracking_assigned -> shipment_dispatched)",
          seed: (order: SeededOrder) =>
            kit.createCarrierFulfilment(order, [{ line: 0, quantity: 3 }]),
          run: (order: SeededOrder, id: string) =>
            kit.producer.advance({
              tenantId: order.tenantId,
              fulfillmentOrderId: id,
              toStatus: "shipment_dispatched",
            }),
        },
      ] as const;

      for (const producer of DISPATCH_PRODUCERS) {
        it(`(${producer.name}) ${producer.label}: dispatch persistence queued ahead of the cleanup scan IS included in the cleanup`, async () => {
          const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
          const id = await producer.seed(order);
          const set = consumers();
          const availableBefore = (await kit.stockOf(order)).available;
          const held = holdOrderLock(order);
          const holderPid = await held.ready;

          // Lock queue order (row locks are granted in request order): the real dispatch persistence, then Orders' own
          // cancellation transaction (lock + cancelled event), then the cleanup the cancellation triggers. Each step
          // is observed WAITING in pg_blocking_pids before the next starts and before the holder lets go.
          const dispatching = producer.run(order, id);
          await untilBlocked(holderPid, 1);
          const cancelling = orderCancellationTx(order);
          await untilBlocked(holderPid, 2);
          const cleaning = set.cancel.consume(kit.cancelMessage(order));
          await untilBlocked(holderPid, 3);
          held.release();
          await held.holder;
          const [dispatched] = await Promise.all([dispatching, cancelling, cleaning]);

          // The dispatch (persisted before the locked scan) was committed by the cleanup, the rest released.
          expect(dispatched.status).toBe(200);
          const persisted = await prisma.fulfillmentOrder.findUnique({ where: { id } });
          expect(persisted?.status).toBe("shipment_dispatched");
          expect(persisted?.dispatchedAt).not.toBeNull();
          const stock = await kit.stockOf(order);
          expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
          expect(stock.ledger).toHaveLength(1);
          expect(stock.ledger[0]).toMatchObject({
            kind: "order_shipment",
            delta: -3,
            fulfillmentOrderId: id,
            orderRef: order.orderId,
          });
          // only the unshipped 2 units were released; the 3 shipped units never came back to Available
          expect(stock.available).toBe(availableBefore + 2);
          expect(logged("inventory.cancel_cleanup.settled")[0]?.fields).toMatchObject({
            commits: 1,
            released: 1,
            units: 2,
          });
          expect(warned("inventory.shipment_commit.not_reserved")).toEqual([]);
          expect(set.deadLetters.snapshot()).toEqual([]);
          // the dispatch's own (late) live event is a pure replay of what the cleanup already committed
          await consumers().dispatch.consume(kit.dispatchMessage(order, id));
          const replayed = await kit.stockOf(order);
          expect(replayed).toMatchObject({ onHand: 7, reserved: 0, version: stock.version });
          expect(replayed.ledger).toHaveLength(1);
        });
      }

      it("(12c') a dispatch that persists AFTER the cleanup released ends as a reported not_reserved — never a silent restock", async () => {
        const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
        const id = await kit.createFulfilment(order, [{ line: 0, quantity: 3 }]);
        const set = consumers();
        await kit.cancelOrder(order);
        await set.cancel.consume(kit.cancelMessage(order));
        expect(await kit.stockOf(order)).toMatchObject({ onHand: 10, reserved: 0 });

        // a carrier observation persists the dispatch only now; its live event arrives afterwards
        await kit.setDispatchedAt(order.tenantId, id, new Date());
        await set.dispatch.consume(kit.dispatchMessage(order, id));

        const stock = await kit.stockOf(order);
        expect(stock).toMatchObject({ onHand: 10, reserved: 0 });
        expect(stock.ledger).toEqual([]);
        expect(warned("inventory.shipment_commit.not_reserved")).toHaveLength(1);
      });

      it("(12d) two cleanup attempts (distinct message ids, concurrent): one commit set, one release", async () => {
        const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
        await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
        const set = consumers({ maxAttempts: 3 });
        const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
        await kit.cancelOrder(order);

        await Promise.all([
          set.cancel.consume(kit.cancelMessage(order, first)),
          set.cancel.consume(kit.cancelMessage(order, second)),
        ]);

        const stock = await kit.stockOf(order);
        expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
        expect(stock.ledger).toHaveLength(1);
        expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [first, second])).toHaveLength(2);
        expect(set.deadLetters.snapshot()).toEqual([]);
      });

      it("(12e) manual mark-shipped vs the cancellation, cancel first: ORDER_NOT_OPEN, no dispatch marker, nothing committed", async () => {
        const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
        const id = await kit.createFulfilment(order, [{ line: 0, quantity: 3 }]);
        const set = consumers();
        const held = holdOrderLock(order, async (tx) => {
          await tx.orderEvent.create({
            data: {
              id: crypto.randomUUID(),
              tenantId: order.tenantId,
              orderId: order.orderId,
              type: "cancelled",
              occurredAt: new Date(),
            },
          });
        });
        const holderPid = await held.ready;

        const marking = kit.producer.markShipped({
          tenantId: order.tenantId,
          fulfillmentOrderId: id,
        });
        await untilBlocked(holderPid, 1);
        held.release();
        await held.holder;
        const refused = await marking;

        expect(refused.status).toBe(409);
        expect(JSON.stringify(refused.body)).toContain("ORDER_NOT_OPEN");
        const row = await prisma.fulfillmentOrder.findUnique({ where: { id } });
        expect(row?.dispatchedAt).toBeNull();
        await set.cancel.consume(kit.cancelMessage(order));
        const stock = await kit.stockOf(order);
        expect(stock).toMatchObject({ onHand: 10, reserved: 0 });
        expect(stock.ledger).toEqual([]);
      });

      it("(12e') manual mark-shipped vs the cancellation, MARK first (concurrent): the cancellation waits behind the marking transaction's lock, the dispatch persists, the cleanup then commits it — never both outcomes", async () => {
        const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
        const id = await kit.createFulfilment(order, [{ line: 0, quantity: 3 }]);
        const set = consumers();
        const availableBefore = (await kit.stockOf(order)).available;

        // The REAL marking transaction (non-bypass role, scope initially unset) pauses after its writes — the Orders
        // lock still held, the dispatch marker written but uncommitted — until the test releases it.
        const paused = deferred<number>();
        const proceed = deferred();
        kit.producerHooks.beforeCommit = async (tx) => {
          const rows = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid()::int AS pid`;
          paused.resolve(rows[0]?.pid ?? -1);
          await proceed.promise;
        };
        const marking = kit.producer.markShipped({
          tenantId: order.tenantId,
          fulfillmentOrderId: id,
        });
        const markingPid = await Promise.race([paused.promise, marking.then(() => -1)]);
        expect(markingPid).toBeGreaterThan(0);

        // Orders' cancellation starts now and must be OBSERVED waiting on the marking transaction's lock.
        const cancelling = orderCancellationTx(order);
        await untilBlocked(markingPid, 1);
        expect(
          await prisma.orderEvent.count({ where: { orderId: order.orderId, type: "cancelled" } }),
        ).toBe(0);
        expect(
          (await prisma.fulfillmentOrder.findUnique({ where: { id } }))?.dispatchedAt,
        ).toBeNull(); // uncommitted: nobody else can see the marker yet

        proceed.resolve();
        const [marked] = await Promise.all([marking, cancelling]);

        // Both settled: the marking won (it held the lock first), so the dispatch IS persisted and the cancellation
        // followed it; the cleanup the cancellation triggers commits the marked dispatch and releases the rest.
        expect(marked.status).toBe(200);
        const persisted = await prisma.fulfillmentOrder.findUnique({ where: { id } });
        expect(persisted?.status).toBe("shipment_dispatched");
        expect(persisted?.dispatchedAt).not.toBeNull();
        expect(
          await prisma.orderEvent.count({ where: { orderId: order.orderId, type: "cancelled" } }),
        ).toBe(1);
        await set.cancel.consume(kit.cancelMessage(order));
        const stock = await kit.stockOf(order);
        expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
        expect(stock.ledger).toHaveLength(1);
        expect(stock.ledger[0]).toMatchObject({ delta: -3, fulfillmentOrderId: id });
        expect(stock.available).toBe(availableBefore + 2);
        expect(logged("inventory.cancel_cleanup.settled")[0]?.fields).toMatchObject({
          commits: 1,
          units: 2,
        });
        expect(set.deadLetters.snapshot()).toEqual([]);
      });

      it("(12f) a failure after the commit but before the release, and again before the inbox marker, rolls everything back; the retry completes once", async () => {
        const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
        await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
        const hooks: Hooks = {
          afterCommit: () => {
            throw new Error("injected failure before the release");
          },
        };
        const set = consumers({ hooks });
        const messageId = crypto.randomUUID();
        await kit.cancelOrder(order);

        // (a) after commit.executeIn, before release.executeIn
        await set.cancel.consume(kit.cancelMessage(order, messageId));
        expect(await kit.stockOf(order)).toMatchObject({ onHand: 10, reserved: 5 });
        expect((await kit.stockOf(order)).ledger).toEqual([]);

        // (b) after commit AND release, before the marker
        delete hooks.afterCommit;
        set.cancelInbox.failRecord = true;
        await set.cancel.consume(kit.cancelMessage(order, messageId));
        const rolledBack = await kit.stockOf(order);
        expect(rolledBack).toMatchObject({ onHand: 10, reserved: 5 });
        expect(rolledBack.ledger).toEqual([]);
        expect(rolledBack.reservations).toHaveLength(1);
        expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [messageId])).toEqual([]);
        expect(set.deadLetters.snapshot().map((entry) => entry.error)).toEqual([
          "injected failure before the release",
          "injected inbox failure",
        ]);

        set.cancelInbox.failRecord = false;
        await set.cancel.consume(kit.cancelMessage(order, messageId));

        const stock = await kit.stockOf(order);
        expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
        expect(stock.ledger).toHaveLength(1);
        expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [messageId])).toHaveLength(1);
      });

      it("(12g) a lock timeout: the waiter fails with the retryable error, writes nothing, and a later retry succeeds", async () => {
        const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
        await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
        await kit.cancelOrder(order);
        const held = holdOrderLock(order);
        await held.ready;
        const set = consumers({ hooks: { lockTimeoutMs: 300 }, maxAttempts: 1 });
        const messageId = crypto.randomUUID();

        // the holder outlives lock_timeout: the waiter fails (retryable) and nothing was written
        await set.cancel.consume(kit.cancelMessage(order, messageId));

        expect(set.deadLetters.snapshot()).toHaveLength(1);
        expect(set.deadLetters.snapshot()[0]?.error).toMatch(/lock|timeout|55P03/i);
        const failed = await kit.stockOf(order);
        expect(failed).toMatchObject({ onHand: 10, reserved: 5 });
        expect(failed.ledger).toEqual([]);
        expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [messageId])).toEqual([]);

        held.release();
        await held.holder;
        const retrying = consumers({ maxAttempts: 3 });
        await retrying.cancel.consume(kit.cancelMessage(order, messageId));

        expect(await kit.stockOf(order)).toMatchObject({ onHand: 7, reserved: 0 });
        expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [messageId])).toHaveLength(1);
      });

      it("(12g') the consumer's own retry loop recovers when the holder lets go after the first timed-out attempt", async () => {
        const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
        await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
        await kit.cancelOrder(order);
        const held = holdOrderLock(order);
        await held.ready;
        const set = consumers({
          hooks: { lockTimeoutMs: 300, onLockFailed: () => held.release() },
          maxAttempts: 3,
        });

        await set.cancel.consume(kit.cancelMessage(order));
        await held.holder;

        expect(set.deadLetters.snapshot()).toEqual([]);
        expect(warned("integration event handler failed; retrying").length).toBeGreaterThanOrEqual(
          1,
        );
        expect(await kit.stockOf(order)).toMatchObject({ onHand: 7, reserved: 0 });
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    // Reconciler (keyset, per-fulfilment tx, marker, no lookback)
    // ---------------------------------------------------------------------------------------------------------------

    describe("reconciler", () => {
      it("(18) a lost dispatch event is committed on the next tick regardless of age (seconds ago and 400 days ago), marker written", async () => {
        const tenantId = newTenant();
        const recent = await kit.seedOrder(tenantId, [{ onHand: 10, reserved: 3 }]);
        const old = await kit.seedOrder(tenantId, [{ onHand: 10, reserved: 4 }]);
        const recentId = await kit.dispatchedFulfilment(recent, [{ line: 0, quantity: 3 }]);
        const oldId = await kit.dispatchedFulfilment(old, [{ line: 0, quantity: 4 }]);
        await kit.setDispatchedAt(tenantId, oldId, new Date(Date.now() - 400 * 24 * 3_600_000));

        const report = await reconciler({ platformTenantId: tenantId }).tick();

        expect(report).toMatchObject({
          scanned: 2,
          attempted: 2,
          committed: 2,
          failed: 0,
          stopped: false,
        });
        expect(await kit.stockOf(recent)).toMatchObject({ onHand: 7, reserved: 0 });
        expect(await kit.stockOf(old)).toMatchObject({ onHand: 6, reserved: 0 });
        expect(await kit.markers(SHIPMENT_COMMIT_RECONCILE_GROUP, [recentId, oldId])).toHaveLength(
          2,
        );
      });

      it("(19) an already ledgered or already marked fulfilment is not selected", async () => {
        const tenantId = newTenant();
        const ledgered = await kit.seedOrder(tenantId, [{ onHand: 10, reserved: 3 }]);
        const marked = await kit.seedOrder(tenantId, [{ onHand: 10, reserved: 3 }]);
        const ledgeredId = await kit.dispatchedFulfilment(ledgered, [{ line: 0, quantity: 3 }]);
        const markedId = await kit.dispatchedFulfilment(marked, [{ line: 0, quantity: 3 }]);
        await consumers().dispatch.consume(kit.dispatchMessage(ledgered, ledgeredId));
        await new PrismaProcessedEventStore(prisma, SHIPMENT_COMMIT_RECONCILE_GROUP).recordIfNew(
          markedId,
          new Date().toISOString(),
        );

        const report = await reconciler({ platformTenantId: tenantId }).tick();

        expect(report).toMatchObject({ scanned: 0, attempted: 0, committed: 0 });
        expect(await kit.stockOf(marked)).toMatchObject({ onHand: 10, reserved: 3 });
        expect((await kit.stockOf(ledgered)).ledger).toHaveLength(1);
      });

      it("(20) a fulfilment with only untracked lines is attempted once, marked, never selected again, and writes no ledger row", async () => {
        const tenantId = newTenant();
        const order = await kit.seedOrder(tenantId, [{ onHand: 5, reserved: 0, orderQuantity: 2 }]);
        // the order line has no stock row at all: nothing to commit
        await prisma.inventoryItem.deleteMany({ where: { tenantId, id: order.lines[0]?.itemId } });
        const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 2 }]);
        const sweeper = reconciler({ platformTenantId: tenantId });

        const first = await sweeper.tick();
        const second = await sweeper.tick();

        expect(first).toMatchObject({ scanned: 1, attempted: 1, committed: 0, zeroEffect: 1 });
        expect(second).toMatchObject({ scanned: 0, attempted: 0 });
        expect(await kit.ledgerOf(tenantId, id)).toEqual([]);
        expect(await kit.markers(SHIPMENT_COMMIT_RECONCILE_GROUP, [id])).toHaveLength(1);
      });

      it("(21) starvation: 250 zero-effect fulfilments older than one committable one — the committable one is committed within the second tick", async () => {
        const tenantId = newTenant();
        const order = await kit.seedOrder(tenantId, [{ onHand: 10, reserved: 3 }]);
        const committable = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
        await kit.setDispatchedAt(tenantId, committable, new Date(Date.now() - 24 * 3_600_000));
        // zero-effect filler: dispatched, but their order does not exist — attempted, acknowledged, nothing else
        const base = Date.now() - 10 * 24 * 3_600_000;
        const filler = Array.from({ length: 250 }, (_, index) => ({
          id: crypto.randomUUID(),
          tenantId,
          orderRef: crypto.randomUUID(),
          items: [{ productRef: crypto.randomUUID(), quantity: 1 }],
          status: "shipment_dispatched",
          dispatchedAt: new Date(base + index),
          updatedAt: new Date(),
        }));
        await prisma.fulfillmentOrder.createMany({ data: filler });
        for (const row of filler) tracked.messageIds.add(row.id);
        const sweeper = reconciler({ platformTenantId: tenantId });

        const first = await sweeper.tick();
        expect(first.attempted).toBe(200);
        expect((await kit.stockOf(order)).ledger).toEqual([]); // not yet reached: older rows first

        const second = await sweeper.tick();

        expect(second).toMatchObject({ scanned: 51, attempted: 51, committed: 1, zeroEffect: 50 });
        expect(await kit.stockOf(order)).toMatchObject({ onHand: 7, reserved: 0 });
        expect(await kit.markers(SHIPMENT_COMMIT_RECONCILE_GROUP, [committable])).toHaveLength(1);
      });

      it("(22) a failing first candidate followed by a good one: the good one commits, the failure is counted and retried after the wrap, with no marker meanwhile", async () => {
        const tenantId = newTenant();
        const bad = await kit.seedOrder(tenantId, [{ onHand: 10, reserved: 3 }]);
        const good = await kit.seedOrder(tenantId, [{ onHand: 10, reserved: 3 }]);
        const badId = await kit.dispatchedFulfilment(bad, [{ line: 0, quantity: 3 }]);
        const goodId = await kit.dispatchedFulfilment(good, [{ line: 0, quantity: 3 }]);
        await kit.setDispatchedAt(tenantId, badId, new Date(Date.now() - 2 * 3_600_000));
        await kit.setDispatchedAt(tenantId, goodId, new Date(Date.now() - 1 * 3_600_000));
        const real = buildCleanup();
        let failing = true;
        const sweeper = reconciler({
          platformTenantId: tenantId,
          cleanup: {
            commitDispatchedById: async (tenant, fulfilmentId, tx, expected) => {
              if (failing && fulfilmentId === badId) throw new Error("injected candidate failure");
              return real.commitDispatchedById(tenant, fulfilmentId, tx, expected);
            },
          },
        });

        const first = await sweeper.tick();

        expect(first).toMatchObject({ attempted: 2, committed: 1, failed: 1 });
        expect(await kit.stockOf(good)).toMatchObject({ onHand: 7, reserved: 0 });
        expect(await kit.stockOf(bad)).toMatchObject({ onHand: 10, reserved: 3 });
        expect(await kit.markers(SHIPMENT_COMMIT_RECONCILE_GROUP, [badId])).toEqual([]);
        expect(await kit.markers(SHIPMENT_COMMIT_RECONCILE_GROUP, [goodId])).toHaveLength(1);

        failing = false;
        const second = await sweeper.tick();

        expect(second).toMatchObject({ attempted: 1, committed: 1, failed: 0 });
        expect(await kit.stockOf(bad)).toMatchObject({ onHand: 7, reserved: 0 });
        expect(await kit.markers(SHIPMENT_COMMIT_RECONCILE_GROUP, [badId])).toHaveLength(1);
      });

      it("(23) a failure mid-commit (after the writes) leaves no marker and nothing written; the next pass commits", async () => {
        const tenantId = newTenant();
        const order = await kit.seedOrder(tenantId, [{ onHand: 10, reserved: 3 }]);
        const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
        const hooks: Hooks = {
          afterCommit: () => {
            throw new Error("injected failure mid-commit");
          },
        };
        const sweeper = reconciler({ platformTenantId: tenantId, cleanup: buildCleanup(hooks) });

        const first = await sweeper.tick();

        expect(first).toMatchObject({ attempted: 1, failed: 1, committed: 0 });
        expect(await kit.stockOf(order)).toMatchObject({ onHand: 10, reserved: 3 });
        expect((await kit.stockOf(order)).ledger).toEqual([]);
        expect(await kit.markers(SHIPMENT_COMMIT_RECONCILE_GROUP, [id])).toEqual([]);

        delete hooks.afterCommit;
        const second = await sweeper.tick();

        expect(second).toMatchObject({ attempted: 1, committed: 1, failed: 0 });
        expect(await kit.stockOf(order)).toMatchObject({ onHand: 7, reserved: 0 });
        expect(await kit.markers(SHIPMENT_COMMIT_RECONCILE_GROUP, [id])).toHaveLength(1);
      });

      it("(23a) a restarted reconciler (fresh cursors) resumes from the oldest candidate and is idempotent", async () => {
        const tenantId = newTenant();
        const orders: SeededOrder[] = [];
        const fulfilments: string[] = [];
        for (let index = 0; index < 6; index += 1) {
          const order = await kit.seedOrder(tenantId, [{ onHand: 10, reserved: 2 }]);
          const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 2 }]);
          await kit.setDispatchedAt(tenantId, id, new Date(Date.now() - (10 - index) * 60_000));
          orders.push(order);
          fulfilments.push(id);
        }
        // the first process is told to stop after three attempts (shutdown mid-tick)
        let attempts = 0;
        const first = await reconciler({ platformTenantId: tenantId }).tick({
          shouldStop: () => attempts++ >= 3,
        });
        expect(first.stopped).toBe(true);
        const doneBefore = await prisma.processedEvent.count({
          where: { consumerGroup: SHIPMENT_COMMIT_RECONCILE_GROUP, messageId: { in: fulfilments } },
        });
        expect(doneBefore).toBeGreaterThanOrEqual(1);
        expect(doneBefore).toBeLessThan(6);

        // a fresh reconciler (process restart) starts from the oldest remaining candidate
        const second = await reconciler({ platformTenantId: tenantId }).tick();
        const third = await reconciler({ platformTenantId: tenantId }).tick();

        expect(second.attempted).toBe(6 - doneBefore);
        expect(third).toMatchObject({ scanned: 0, attempted: 0 });
        for (const order of orders) {
          const stock = await kit.stockOf(order);
          expect(stock).toMatchObject({ onHand: 8, reserved: 0 });
          expect(stock.ledger).toHaveLength(1);
        }
      });

      it("(23b) two reconcilers running concurrently (two workers): every fulfilment is committed exactly once and the counts add up", async () => {
        const tenantId = newTenant();
        const orders: SeededOrder[] = [];
        const fulfilments: string[] = [];
        for (let index = 0; index < 8; index += 1) {
          const order = await kit.seedOrder(tenantId, [{ onHand: 10, reserved: 2 }]);
          fulfilments.push(await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 2 }]));
          orders.push(order);
        }

        const [one, two] = await Promise.all([
          reconciler({ platformTenantId: tenantId }).tick(),
          reconciler({ platformTenantId: tenantId }).tick(),
        ]);

        expect(one.committed + two.committed).toBe(8);
        expect(one.failed + two.failed).toBe(0);
        for (const report of [one, two]) {
          expect(report.attempted).toBe(
            report.committed + report.zeroEffect + report.noop + report.failed,
          );
        }
        for (const order of orders) {
          const stock = await kit.stockOf(order);
          expect(stock).toMatchObject({ onHand: 8, reserved: 0 });
          expect(stock.ledger).toHaveLength(1);
        }
        expect(await kit.markers(SHIPMENT_COMMIT_RECONCILE_GROUP, fulfilments)).toHaveLength(8);
      });
    });

    // ---------------------------------------------------------------------------------------------------------------
    // Tenant discovery under an RLS-enforcing non-bypass role
    // ---------------------------------------------------------------------------------------------------------------

    describe("tenant discovery (RLS-enforced)", () => {
      it("(23c) the directory page under the platform scope returns both merchants (a suspended one included); an unscoped read returns zero", async () => {
        const platform = newTenant();
        const [a, b] = [newTenant(), newTenant()].sort();
        await addDirectoryTenants(platform, [
          { id: a ?? "", status: "active" },
          { id: b ?? "", status: "suspended" },
        ]);

        const page = await readTenantDirectoryPage({ prisma: rls, platformTenantId: platform });
        const unscoped = await runWithRlsRoleUnscoped(prisma, RLS_TABLES, (tx) =>
          tx.tenant.findMany({ where: { tenantId: platform } }),
        );
        const scopedToAMerchant = await runWithRlsEnforced(prisma, a ?? "", RLS_TABLES, (tx) =>
          tx.tenant.findMany({ where: { tenantId: platform } }),
        );

        expect(page).toEqual({ ids: [a, b], next: null });
        expect(unscoped).toEqual([]);
        expect(scopedToAMerchant).toEqual([]); // a merchant scope never sees the platform's directory
      });

      it("(23d) directory pagination: 120 directory rows are covered over three ticks (49 + the platform scope / 50 / 21, never above 50), then the cycle wraps", async () => {
        const platform = newTenant();
        const directory = Array.from({ length: 120 }, () => newTenant()).sort();
        await addDirectoryTenants(
          platform,
          directory.map((id) => ({ id })),
        );
        // a committable fulfilment in the 2nd page (rank 70) and one in the 3rd (rank 110)
        const second = await kit.seedOrder(directory[70] ?? "", [{ onHand: 10, reserved: 2 }]);
        const third = await kit.seedOrder(directory[110] ?? "", [{ onHand: 10, reserved: 2 }]);
        await kit.dispatchedFulfilment(second, [{ line: 0, quantity: 2 }]);
        await kit.dispatchedFulfilment(third, [{ line: 0, quantity: 2 }]);
        const sweeper = reconciler({ mode: "multi", platformTenantId: platform });

        const one = await sweeper.tick();
        expect((await kit.stockOf(second)).ledger).toEqual([]);
        expect((await kit.stockOf(third)).ledger).toEqual([]);
        const two = await sweeper.tick();
        expect((await kit.stockOf(second)).ledger).toHaveLength(1);
        expect((await kit.stockOf(third)).ledger).toEqual([]);
        const three = await sweeper.tick();
        expect((await kit.stockOf(third)).ledger).toHaveLength(1);
        const four = await sweeper.tick();

        // the platform tenant (no directory row of its own) is visited once per cycle INSIDE the 50-tenant tick cap:
        // page 1 is 49 directory rows + the platform scope, so 120 rows page as 49 / 50 / 21 and never exceed 50
        const visited = [
          one.tenantsVisited,
          two.tenantsVisited,
          three.tenantsVisited,
          four.tenantsVisited,
        ];
        expect(visited).toEqual([50, 50, 21, 50]);
        for (const count of visited) expect(count).toBeLessThanOrEqual(50);
        expect([one.committed, two.committed, three.committed, four.committed]).toEqual([
          0, 1, 1, 0,
        ]);
      });

      it("(23e) an empty first tenant does not block the next tenant's progress", async () => {
        const platform = newTenant();
        const [empty, busy] = [newTenant(), newTenant()].sort();
        await addDirectoryTenants(platform, [{ id: empty ?? "" }, { id: busy ?? "" }]);
        const order = await kit.seedOrder(busy ?? "", [{ onHand: 10, reserved: 2 }]);
        await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 2 }]);

        const report = await reconciler({ mode: "multi", platformTenantId: platform }).tick();

        expect(report.committed).toBe(1);
        expect(report.tenantErrors).toBe(0);
        expect(await kit.stockOf(order)).toMatchObject({ onHand: 8, reserved: 0 });
      });

      it("(23f) every attempt runs under the MERCHANT scope; a fulfilment of tenant B is invisible to a query run as tenant A", async () => {
        const platform = newTenant();
        const [a, b] = [newTenant(), newTenant()].sort();
        await addDirectoryTenants(platform, [{ id: a ?? "" }, { id: b ?? "" }]);
        const orderA = await kit.seedOrder(a ?? "", [{ onHand: 10, reserved: 2 }]);
        const orderB = await kit.seedOrder(b ?? "", [{ onHand: 10, reserved: 2 }]);
        const idA = await kit.dispatchedFulfilment(orderA, [{ line: 0, quantity: 2 }]);
        const idB = await kit.dispatchedFulfilment(orderB, [{ line: 0, quantity: 2 }]);
        const real = buildCleanup();
        const scopes: { tenant: string; scope: string | null }[] = [];

        await reconciler({
          mode: "multi",
          platformTenantId: platform,
          cleanup: {
            commitDispatchedById: async (tenant, fulfilmentId, tx, expected) => {
              const rows = await (tx as TransactionClient).$queryRaw<{ scope: string | null }[]>`
              SELECT current_setting('app.tenant_id', true) AS scope`;
              scopes.push({ tenant, scope: rows[0]?.scope ?? null });
              return real.commitDispatchedById(tenant, fulfilmentId, tx, expected);
            },
          },
        }).tick();

        expect(scopes).toHaveLength(2);
        for (const seen of scopes) expect(seen.scope).toBe(seen.tenant);
        expect(scopes.map((seen) => seen.scope).sort()).toEqual([a, b].sort());
        expect(scopes.map((seen) => seen.scope)).not.toContain(platform);

        const asA = await runWithRlsEnforced(
          prisma,
          a ?? "",
          RLS_TABLES,
          (tx) =>
            tx.$queryRaw<{ id: string }[]>`
          SELECT id::text AS id FROM "fulfillment"."fulfillment_orders" WHERE id IN (${idA}::uuid, ${idB}::uuid)`,
        );
        expect(asA.map((row) => row.id)).toEqual([idA]);
      });

      it("(23g) single mode visits only the configured tenant", async () => {
        const [mine, other] = [newTenant(), newTenant()];
        const orderMine = await kit.seedOrder(mine, [{ onHand: 10, reserved: 2 }]);
        const orderOther = await kit.seedOrder(other, [{ onHand: 10, reserved: 2 }]);
        await kit.dispatchedFulfilment(orderMine, [{ line: 0, quantity: 2 }]);
        await kit.dispatchedFulfilment(orderOther, [{ line: 0, quantity: 2 }]);

        const report = await reconciler({ mode: "single", platformTenantId: mine }).tick();

        expect(report).toMatchObject({ tenantsVisited: 1, committed: 1 });
        expect(await kit.stockOf(orderMine)).toMatchObject({ onHand: 8, reserved: 0 });
        expect(await kit.stockOf(orderOther)).toMatchObject({ onHand: 10, reserved: 2 });
      });

      it("(23h) EXPLAIN evidence on a sized fixture: the candidate query uses fulfillment_orders_dispatched_idx and the anti-join reaches inventory_adjustments through an index (the once index or the order-ledger index), never a sequential scan", async () => {
        const prefix = `t3c-explain-${crypto.randomUUID().slice(0, 8)}`;
        const explainTenant = `${prefix}-0`;
        tracked.tenants.add(explainTenant);
        for (let n = 0; n < 40; n += 1) tracked.tenants.add(`${prefix}-${n}`);
        await prisma.$executeRaw`
        INSERT INTO "fulfillment"."fulfillment_orders"
          ("id", "tenant_id", "order_ref", "items", "status", "carrier_reference", "packages", "version",
           "created_at", "updated_at", "dispatched_at")
        SELECT gen_random_uuid(), ${prefix} || '-' || (g % 40), gen_random_uuid()::text, '[]'::jsonb,
               'shipment_dispatched', '{}'::jsonb, '[]'::jsonb, 0, now(), now(),
               CASE WHEN g % 3 = 0 THEN now() - (g || ' seconds')::interval END
          FROM generate_series(1, 12000) g`;
        await prisma.$executeRaw`
        INSERT INTO "inventory"."inventory_adjustments"
          ("id", "tenant_id", "item_id", "product_ref", "warehouse_id", "kind", "reason", "delta",
           "on_hand_after", "reserved_after", "order_ref", "fulfillment_order_id")
        SELECT gen_random_uuid(), fo."tenant_id", gen_random_uuid(), 'p', 'w', 'order_shipment', 'correction', -1, 5, 0,
               fo."order_ref", fo."id"
          FROM "fulfillment"."fulfillment_orders" fo
         WHERE fo."tenant_id" LIKE ${prefix + "-%"} AND fo."dispatched_at" IS NOT NULL AND random() < 0.5`;
        await prisma.$executeRawUnsafe(`ANALYZE "fulfillment"."fulfillment_orders"`);
        await prisma.$executeRawUnsafe(`ANALYZE "inventory"."inventory_adjustments"`);

        // The statement is the reconciler's own: pin that the test and the source text agree.
        const statement = candidateSql(explainTenant, 10);
        const source = readFileSync(
          new URL("../inventory/shipment-commit-reconciler.ts", import.meta.url),
          "utf8",
        );
        const squash = (text: string) => text.replace(/\s+/g, " ").trim();
        for (const fragment of [
          `fo.dispatched_at IS NOT NULL`,
          `(fo.dispatched_at, fo.id) > (`,
          `a.kind = 'order_shipment'`,
          `a.fulfillment_order_id = fo.id`,
          `p.consumer_group = 'inventory.shipment-commit.reconcile'`,
          `ORDER BY fo.dispatched_at ASC, fo.id ASC`,
        ]) {
          expect(squash(source)).toContain(fragment);
          expect(squash(statement)).toContain(fragment);
        }

        const plan = await runWithRlsEnforced(prisma, explainTenant, RLS_TABLES, (tx) =>
          tx.$queryRawUnsafe<{ "QUERY PLAN": unknown }[]>(`EXPLAIN (FORMAT JSON) ${statement}`),
        );
        const text = JSON.stringify(plan);
        process.stdout.write(`inventory.shipment_commit.explain ${text}\n`);
        expect(text).toContain("fulfillment_orders_dispatched_idx");
        // Both inventory_adjustments_order_shipment_once_idx and the order-ledger partial index
        // (inventory_adjustments_order_ledger_idx, 3b-1b-3) give tenant-bounded index access to order_shipment rows, so the
        // planner may legitimately pick either for the anti-join. What must hold: an index on that table, no seq scan of it.
        const nodes = planNodes(plan);
        expect(usesIndex(nodes, "fulfillment_orders_dispatched_idx")).toBe(true);
        // an allowed adjustments index scan whose OWN Index Cond carries the tenant equality (an allowed index with no
        // tenant condition, or an unlisted index, does not count), and no sequential scan of the table
        expect(hasTenantBoundedAdjustmentScan(nodes)).toBe(true);
        expect(seqScansOfAdjustments(nodes)).toEqual([]);

        await prisma.inventoryAdjustment.deleteMany({
          where: { tenantId: { startsWith: `${prefix}-` } },
        });
        await prisma.fulfillmentOrder.deleteMany({
          where: { tenantId: { startsWith: `${prefix}-` } },
        });
      });

      it("(23i) EXPLAIN at scale: ONE tenant with 20,000 dispatched orders (every other one unshipped) probes inventory_adjustments by tenant AND fulfilment in the scan's own Index Cond", async () => {
        const prefix = `t3c-big-${crypto.randomUUID().slice(0, 8)}`;
        const bigTenant = `${prefix}-big`;
        const others = Array.from({ length: 5 }, (_, n) => `${prefix}-other-${n}`);
        for (const tenant of [bigTenant, ...others]) tracked.tenants.add(tenant);
        try {
          // deterministic (no random()): dispatch order is the series order; odd positions of the big tenant are shipped
          await prisma.$executeRaw`
          INSERT INTO "fulfillment"."fulfillment_orders"
            ("id", "tenant_id", "order_ref", "items", "status", "carrier_reference", "packages", "version",
             "created_at", "updated_at", "dispatched_at")
          SELECT gen_random_uuid(), ${bigTenant}, gen_random_uuid()::text, '[]'::jsonb,
                 'shipment_dispatched', '{}'::jsonb, '[]'::jsonb, 0, now(), now(),
                 timestamp '2026-01-01 00:00:00' + (g || ' seconds')::interval
            FROM generate_series(1, 20000) g`;
          // the other tenants stay: fully shipped histories that make tenant_id a skewed, multi-valued column
          await prisma.$executeRaw`
          INSERT INTO "fulfillment"."fulfillment_orders"
            ("id", "tenant_id", "order_ref", "items", "status", "carrier_reference", "packages", "version",
             "created_at", "updated_at", "dispatched_at")
          SELECT gen_random_uuid(), ${prefix} || '-other-' || (g % 5), gen_random_uuid()::text, '[]'::jsonb,
                 'shipment_dispatched', '{}'::jsonb, '[]'::jsonb, 0, now(), now(),
                 timestamp '2026-01-01 00:00:00' + (g || ' seconds')::interval
            FROM generate_series(1, 5000) g`;
          await prisma.$executeRaw`
          INSERT INTO "inventory"."inventory_adjustments"
            ("id", "tenant_id", "item_id", "product_ref", "warehouse_id", "kind", "reason", "delta",
             "on_hand_after", "reserved_after", "order_ref", "fulfillment_order_id")
          SELECT gen_random_uuid(), ranked."tenant_id", gen_random_uuid(), 'p', 'w', 'order_shipment', 'correction',
                 -1, 5, 0, ranked."order_ref", ranked."id"
            FROM (SELECT fo."id", fo."tenant_id", fo."order_ref",
                         row_number() OVER (PARTITION BY fo."tenant_id" ORDER BY fo."dispatched_at", fo."id") AS position
                    FROM "fulfillment"."fulfillment_orders" fo
                   WHERE fo."tenant_id" LIKE ${prefix + "-%"}) ranked
           WHERE ranked."tenant_id" <> ${bigTenant} OR ranked.position % 2 = 1`;
          await prisma.$executeRawUnsafe(`ANALYZE "fulfillment"."fulfillment_orders"`);
          await prisma.$executeRawUnsafe(`ANALYZE "inventory"."inventory_adjustments"`);

          const plan = await runWithRlsEnforced(prisma, bigTenant, RLS_TABLES, (tx) =>
            tx.$queryRawUnsafe<{ "QUERY PLAN": unknown }[]>(
              `EXPLAIN (FORMAT JSON) ${candidateSql(bigTenant, 10)}`,
            ),
          );
          process.stdout.write(`inventory.shipment_commit.explain_large ${JSON.stringify(plan)}
`);
          const nodes = planNodes(plan);
          expect(usesIndex(nodes, "fulfillment_orders_dispatched_idx")).toBe(true);
          expect(seqScansOfAdjustments(nodes)).toEqual([]);
          // a tenant-wide bitmap (+ Materialize) would be replayed per unmatched outer order: the per-order key must be
          // in the scan's own Index Cond — a Join Filter or heap Filter does not count
          expect(hasSelectiveAdjustmentProbe(nodes)).toBe(true);
        } finally {
          await prisma.inventoryAdjustment.deleteMany({
            where: { tenantId: { startsWith: `${prefix}-` } },
          });
          await prisma.fulfillmentOrder.deleteMany({
            where: { tenantId: { startsWith: `${prefix}-` } },
          });
        }
      }, 180_000);
    });

    // ---------------------------------------------------------------------------------------------------------------
    // Release-order counterexamples
    // ---------------------------------------------------------------------------------------------------------------

    it("(27) an OLD-style unconditional release after a marked dispatch: the new worker reports not_reserved and invents no stock; a pre-cutover dispatch stays pre_cutover", async () => {
      const order = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 5 }]);
      const id = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const set = consumers();
      // what the previous release's cancellation did: release EVERY reservation of the order, with no commit
      const inventory = wireInventory({ serializer, idGenerator: ids, clock, prisma: rls });
      const items = inventory.inventoryItemRepository;
      const released = await new PrismaUnitOfWork(rls, LONG).run(async (tx) => {
        await setTenantScope(tx, order.tenantId);
        return new ReleaseOrderReservations({ items, idGenerator: ids, clock }).executeIn(
          {
            tenantId: order.tenantId,
            orderRef: order.orderId,
            productIds: order.lines.map((line) => line.productId),
          },
          tx,
        );
      });
      expect(released.ok).toBe(true);
      await kit.cancelOrder(order);

      await set.dispatch.consume(kit.dispatchMessage(order, id));

      const stock = await kit.stockOf(order);
      expect(stock).toMatchObject({ onHand: 10, reserved: 0 });
      expect(stock.ledger).toEqual([]);
      expect(warned("inventory.shipment_commit.not_reserved")).toHaveLength(1);

      // new worker + OLD API dispatch: no `dispatched_at`, so the event stays intentionally pre_cutover
      const oldApi = await kit.seedOrder(newTenant(), [{ onHand: 10, reserved: 3 }]);
      const oldId = await kit.dispatchedFulfilment(oldApi, [{ line: 0, quantity: 3 }]);
      await kit.setDispatchedAt(oldApi.tenantId, oldId, null);
      await set.dispatch.consume(kit.dispatchMessage(oldApi, oldId));
      expect(warned("inventory.shipment_commit.pre_cutover")).toHaveLength(1);
      expect(await kit.stockOf(oldApi)).toMatchObject({ onHand: 10, reserved: 3 });
    });
  },
);

// -----------------------------------------------------------------------------------------------------------------
// Cases 24-26: schema absent / partially applied — a DISPOSABLE database on the test server, never the shared one.
// -----------------------------------------------------------------------------------------------------------------

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const DB_PACKAGE = join(REPO_ROOT, "packages", "db");
const SCHEMA_DIR = join(DB_PACKAGE, "prisma", "schema");
const PRISMA_CLI = join(DB_PACKAGE, "node_modules", "prisma", "build", "index.js");
const SHIPMENT_MIGRATION = "20261213000000_inventory_order_shipment";
const RETURNS_MIGRATION = "20261214000000_returns_restock";
const LEDGER = `"inventory"."inventory_adjustments"`;
const KIND_CHECK = `CHECK ("kind" IN ('receive', 'adjust', 'transfer_out', 'transfer_in', 'order_shipment'))`;
const SHIPMENT_CHECK = `CHECK ("kind" <> 'order_shipment' OR ("order_ref" IS NOT NULL AND "fulfillment_order_id" IS NOT NULL AND "delta" < 0))`;
const ONCE_INDEX = "inventory_adjustments_order_shipment_once_idx";
// 3b-1b-3 T1b (migration 20261214000000_returns_restock, inventory half): the six-kind CHECK, the order_return CHECK and
// the two partial indexes. The probe vouches only for the return_request_id COLUMN; the rest is restored/removed so the
// disposable database stays equal to what the real migration leaves behind.
const RETURN_CHECK_NAME = "inventory_adjustments_order_return_check";
const RETURN_CHECK = `CHECK (("kind" = 'order_return' AND "order_ref" IS NOT NULL AND "order_ref" ~ '[^[:space:]]' AND "return_request_id" IS NOT NULL AND "fulfillment_order_id" IS NULL AND "delta" > 0 AND "reason" = 'return_restock' AND "actor_id" IS NOT NULL AND "actor_id" ~ '[^[:space:]]') OR ("kind" <> 'order_return' AND "return_request_id" IS NULL))`;
const RETURN_ONCE_INDEX = "inventory_adjustments_order_return_once_idx";
const ORDER_LEDGER_INDEX = "inventory_adjustments_order_ledger_idx";
const RETURN_COLUMN_ITEM = "column:inventory.inventory_adjustments.return_request_id";
// 3b-2b-2 (migration 20261217000000_order_refund_restock): the seventh kind, its column, CHECK and claim index.
const REFUND_RESTOCK_MIGRATION = "20261217000000_order_refund_restock";
const SEVEN_KIND_CHECK = `CHECK ("kind" IN ('receive', 'adjust', 'transfer_out', 'transfer_in', 'order_shipment', 'order_return', 'order_refund'))`;
const REFUND_CHECK_NAME = "inventory_adjustments_order_refund_check";
const REFUND_CHECK = RETURN_CHECK.replaceAll("order_return", "order_refund").replaceAll(
  "return_request_id",
  "refund_request_id",
);
const REFUND_ONCE_INDEX = "inventory_adjustments_order_refund_once_idx";
const REFUND_COLUMN_ITEM = "column:inventory.inventory_adjustments.refund_request_id";
const WRONG_TABLE = `"inventory"."t3c_wrong_table"`;

const drop = (name: string) => `ALTER TABLE ${LEDGER} DROP CONSTRAINT IF EXISTS "${name}"`;
/** The healthy MIGRATED catalog: the shipment objects of 20261213 and the inventory halves of 20261214 and 20261217, every variant starts and ends here. */
const HEAL: readonly string[] = [
  `DROP TABLE IF EXISTS ${WRONG_TABLE}`,
  `ALTER TABLE ${LEDGER} ADD COLUMN IF NOT EXISTS "return_request_id" UUID`,
  `ALTER TABLE ${LEDGER} ADD COLUMN IF NOT EXISTS "refund_request_id" UUID`,
  `DROP INDEX IF EXISTS "inventory"."${ONCE_INDEX}"`,
  `DROP INDEX IF EXISTS "inventory"."${RETURN_ONCE_INDEX}"`,
  `DROP INDEX IF EXISTS "inventory"."${ORDER_LEDGER_INDEX}"`,
  drop("inventory_adjustments_kind_check"),
  drop("inventory_adjustments_order_shipment_check"),
  drop(RETURN_CHECK_NAME),
  drop(REFUND_CHECK_NAME),
  `DROP INDEX IF EXISTS "inventory"."${REFUND_ONCE_INDEX}"`,
  `ALTER TABLE ${LEDGER} ADD CONSTRAINT "inventory_adjustments_kind_check" ${SEVEN_KIND_CHECK}`,
  `ALTER TABLE ${LEDGER} ADD CONSTRAINT "inventory_adjustments_order_shipment_check" ${SHIPMENT_CHECK}`,
  `ALTER TABLE ${LEDGER} ADD CONSTRAINT "${RETURN_CHECK_NAME}" ${RETURN_CHECK}`,
  `ALTER TABLE ${LEDGER} ADD CONSTRAINT "${REFUND_CHECK_NAME}" ${REFUND_CHECK}`,
  `CREATE UNIQUE INDEX "${REFUND_ONCE_INDEX}" ON ${LEDGER} ("tenant_id", "refund_request_id", "item_id") WHERE "kind" = 'order_refund'`,
  `CREATE UNIQUE INDEX "${ONCE_INDEX}" ON ${LEDGER} ("tenant_id", "fulfillment_order_id", "item_id") WHERE "kind" = 'order_shipment'`,
  `CREATE UNIQUE INDEX "${RETURN_ONCE_INDEX}" ON ${LEDGER} ("tenant_id", "return_request_id", "item_id") WHERE "kind" = 'order_return'`,
  `CREATE INDEX "${ORDER_LEDGER_INDEX}" ON ${LEDGER} ("tenant_id", "order_ref", "item_id") WHERE "kind" IN ('order_shipment', 'order_return', 'order_refund')`,
];

interface SchemaVariant {
  readonly name: string;
  /** What the probe must report missing. */
  readonly missing: readonly string[];
  /** Applied on top of the healthy (migrated) schema. */
  readonly statements: readonly string[];
}

const SCHEMA_VARIANTS: readonly SchemaVariant[] = [
  {
    name: "(25a) columns and CHECKs present, unique index dropped",
    missing: ["index:unique"],
    statements: [`DROP INDEX "inventory"."${ONCE_INDEX}"`],
  },
  {
    name: "(25b) a WEAKENED shipment CHECK (OR instead of AND inside the consequence)",
    missing: ["check:order_shipment"],
    statements: [
      drop("inventory_adjustments_order_shipment_check"),
      `ALTER TABLE ${LEDGER} ADD CONSTRAINT "inventory_adjustments_order_shipment_check" CHECK ("kind" <> 'order_shipment' OR ("order_ref" IS NOT NULL OR "fulfillment_order_id" IS NOT NULL OR "delta" < 0))`,
    ],
  },
  {
    name: "(25c) a kind CHECK that EXCLUDES order_shipment",
    missing: ["check:kind"],
    statements: [
      drop("inventory_adjustments_kind_check"),
      `ALTER TABLE ${LEDGER} ADD CONSTRAINT "inventory_adjustments_kind_check" CHECK ("kind" IN ('receive', 'adjust', 'transfer_out', 'transfer_in', 'order_shipment') AND "kind" <> 'order_shipment')`,
    ],
  },
  {
    name: "(25d) a unique index on the wrong key (tenant_id, item_id)",
    missing: ["index:unique"],
    statements: [
      `DROP INDEX "inventory"."${ONCE_INDEX}"`,
      `CREATE UNIQUE INDEX "${ONCE_INDEX}" ON ${LEDGER} ("tenant_id", "item_id") WHERE "kind" = 'order_shipment'`,
    ],
  },
  {
    name: "(25e) the right key with a different partial predicate",
    missing: ["index:unique"],
    statements: [
      `DROP INDEX "inventory"."${ONCE_INDEX}"`,
      `CREATE UNIQUE INDEX "${ONCE_INDEX}" ON ${LEDGER} ("tenant_id", "fulfillment_order_id", "item_id") WHERE "kind" = 'receive'`,
    ],
  },
  {
    name: "(25f) same-named CHECKs and unique index on ANOTHER table",
    missing: ["check:kind", "check:order_shipment", "index:unique"],
    statements: [
      `CREATE TABLE ${WRONG_TABLE} ("tenant_id" TEXT, "fulfillment_order_id" UUID, "item_id" UUID, "kind" TEXT, "order_ref" TEXT, "delta" INTEGER)`,
      `ALTER TABLE ${WRONG_TABLE} ADD CONSTRAINT "inventory_adjustments_kind_check" ${KIND_CHECK}`,
      `ALTER TABLE ${WRONG_TABLE} ADD CONSTRAINT "inventory_adjustments_order_shipment_check" ${SHIPMENT_CHECK}`,
      drop("inventory_adjustments_kind_check"),
      drop("inventory_adjustments_order_shipment_check"),
      `DROP INDEX "inventory"."${ONCE_INDEX}"`,
      `CREATE UNIQUE INDEX "${ONCE_INDEX}" ON ${WRONG_TABLE} ("tenant_id", "fulfillment_order_id", "item_id") WHERE "kind" = 'order_shipment'`,
    ],
  },
  {
    name: "(25g) an INVALID unique index (a failed concurrent build)",
    missing: ["index:unique"],
    statements: [
      `UPDATE pg_index SET indisvalid = false WHERE indexrelid = 'inventory.${ONCE_INDEX}'::regclass`,
    ],
  },
  {
    name: "(25h) a shipment CHECK that was never validated (NOT VALID)",
    missing: ["check:order_shipment"],
    statements: [
      drop("inventory_adjustments_order_shipment_check"),
      `ALTER TABLE ${LEDGER} ADD CONSTRAINT "inventory_adjustments_order_shipment_check" ${SHIPMENT_CHECK} NOT VALID`,
    ],
  },
  {
    // The worker's generated client selects return_request_id on every read: a database that has the whole shipment
    // schema AND the six-kind CHECK but not this one column must still withhold delivery (3b-1b-3 T1b, R2.6).
    name: "(25i) a healthy shipment schema missing ONLY the return_request_id column",
    missing: [RETURN_COLUMN_ITEM],
    statements: [`ALTER TABLE ${LEDGER} DROP COLUMN "return_request_id"`],
  },
  {
    name: "(25j) everything but the refund_request_id column",
    missing: [REFUND_COLUMN_ITEM],
    statements: [`ALTER TABLE ${LEDGER} DROP COLUMN "refund_request_id"`],
  },
];

/** What the migration added, taken away again (the "migration not applied" state of a database holding queued rows). */
const REGRESS: readonly string[] = [
  `DROP TABLE IF EXISTS ${WRONG_TABLE}`,
  // 20261217 whole: dropping a column takes its CHECKs with it
  ...["restock_item_id", "restock_warehouse_id", "restocked_quantity"].map(
    (column) => `ALTER TABLE "orders"."order_refund_request_lines" DROP COLUMN "${column}"`,
  ),
  `DROP INDEX IF EXISTS "inventory"."${REFUND_ONCE_INDEX}"`,
  drop(REFUND_CHECK_NAME),
  `ALTER TABLE ${LEDGER} DROP COLUMN IF EXISTS "refund_request_id"`,
  // section 4 of 20261214 (the returns columns) next, in reverse creation order: the migration is replayed whole after
  // its _prisma_migrations row is deleted below, so every object it creates must be gone or the replay fails
  // (`column "submission_key" ... already exists`, 42701)
  `DROP INDEX IF EXISTS "returns"."return_requests_submission_key_idx"`,
  `ALTER TABLE "returns"."return_requests" DROP CONSTRAINT IF EXISTS "return_requests_submission_digest_check"`,
  `ALTER TABLE "returns"."return_requests" DROP CONSTRAINT IF EXISTS "return_requests_submission_key_len_check"`,
  `ALTER TABLE "returns"."return_requests" DROP CONSTRAINT IF EXISTS "return_requests_submission_pair_check"`,
  `ALTER TABLE "returns"."return_requests" DROP COLUMN IF EXISTS "receipt_evidence"`,
  `ALTER TABLE "returns"."return_requests" DROP COLUMN IF EXISTS "decision"`,
  `ALTER TABLE "returns"."return_requests" DROP COLUMN IF EXISTS "submission_digest"`,
  `ALTER TABLE "returns"."return_requests" DROP COLUMN IF EXISTS "submission_key"`,
  // the inventory half of 20261214 next (its objects name order_ref / return_request_id), so it can be re-applied
  `DROP INDEX IF EXISTS "inventory"."${ORDER_LEDGER_INDEX}"`,
  `DROP INDEX IF EXISTS "inventory"."${RETURN_ONCE_INDEX}"`,
  drop(RETURN_CHECK_NAME),
  `ALTER TABLE ${LEDGER} DROP COLUMN IF EXISTS "return_request_id"`,
  `DROP INDEX IF EXISTS "inventory"."${ONCE_INDEX}"`,
  `DROP INDEX IF EXISTS "fulfillment"."fulfillment_orders_dispatched_idx"`,
  drop("inventory_adjustments_order_shipment_check"),
  drop("inventory_adjustments_kind_check"),
  `ALTER TABLE ${LEDGER} ADD CONSTRAINT "inventory_adjustments_kind_check" CHECK ("kind" IN ('receive', 'adjust', 'transfer_out', 'transfer_in'))`,
  `ALTER TABLE ${LEDGER} DROP COLUMN "order_ref"`,
  `ALTER TABLE ${LEDGER} DROP COLUMN "fulfillment_order_id"`,
  `ALTER TABLE "fulfillment"."fulfillment_orders" DROP COLUMN "manual_carrier_name"`,
  `ALTER TABLE "fulfillment"."fulfillment_orders" DROP COLUMN "tracking_url"`,
  `ALTER TABLE "fulfillment"."fulfillment_orders" DROP COLUMN "dispatched_at"`,
  `DELETE FROM "_prisma_migrations" WHERE "migration_name" IN ('${SHIPMENT_MIGRATION}', '${RETURNS_MIGRATION}', '${REFUND_RESTOCK_MIGRATION}')`,
];

const WORKER_ENV = {
  REDIS_URL: "redis://localhost:6379",
  AUTH_ISSUER_URL: "https://auth.morbeh.local",
  AUTH_JWKS_URL: "https://auth.morbeh.local/.well-known/jwks.json",
  APP_ENV: "local",
  EVENT_TRANSPORT: "postgres",
  OUTBOX_RELAY_ENABLED: "true",
  OUTBOX_RELAY_INTERVAL_MS: "200",
  TRACKING_INGEST_ENABLED: "false",
} as const;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

describe.runIf(Boolean(databaseUrl))(
  "shipment-commit schema gating on a disposable database (cases 24-26)",
  () => {
    const dbName = `t3c_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const tracked = { tenants: new Set<string>(), messageIds: new Set<string>() };
    const serializer = new JsonEventSerializer();
    let admin: Database;
    let url = "";
    let db: Database;
    let kit: Kit;

    const migrate = (): void => {
      if (!existsSync(PRISMA_CLI)) throw new Error(`prisma CLI not found at ${PRISMA_CLI}`);
      try {
        execFileSync(process.execPath, [PRISMA_CLI, "migrate", "deploy", "--schema", SCHEMA_DIR], {
          cwd: DB_PACKAGE,
          env: { ...process.env, DATABASE_URL: url, DIRECT_URL: url },
          stdio: "pipe",
          timeout: 240_000,
        });
      } catch (error) {
        const failure = error as { stdout?: Buffer; stderr?: Buffer; message: string };
        throw new Error(
          `prisma migrate deploy failed: ${failure.message}\n${String(failure.stdout)}\n${String(failure.stderr)}`,
        );
      }
    };
    const run = async (statements: readonly string[]): Promise<void> => {
      for (const statement of statements) await db.$executeRawUnsafe(statement);
    };
    const heal = (): Promise<void> => run(HEAL);

    /** A queued dispatch (the real hand-off's outbox row) and a queued cancellation for one fresh order. */
    async function queueWorld() {
      const order = await kit.seedOrder(crypto.randomUUID(), [{ onHand: 10, reserved: 5 }]);
      const fulfilmentId = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const dispatchRow = await kit.dispatchOutboxRow(fulfilmentId);
      await kit.cancelOrder(order);
      const cancelRowId = await kit.queueCancellation(order);
      return { order, fulfilmentId, dispatchRowId: dispatchRow.id, cancelRowId };
    }

    /** A queued dispatch ALONE (no cancellation): only the dispatch consumer can give it a stock effect. */
    async function queueDispatchOnly() {
      const order = await kit.seedOrder(crypto.randomUUID(), [{ onHand: 10, reserved: 5 }]);
      const fulfilmentId = await kit.dispatchedFulfilment(order, [{ line: 0, quantity: 3 }]);
      const dispatchRow = await kit.dispatchOutboxRow(fulfilmentId);
      return { order, fulfilmentId, dispatchRowId: dispatchRow.id };
    }

    const rowStatuses = async (rowIds: readonly string[]) =>
      (await db.outboxEntry.findMany({ where: { id: { in: [...rowIds] } } })).map((row) => ({
        id: row.id,
        status: row.status,
        attempts: row.attempts,
      }));

    // Every booted worker is stopped after its test even when an assertion threw first, so a failing case can never
    // leave a live delivery loop consuming the NEXT case's queued rows (`stop()` is idempotent).
    const running: { stop: () => Promise<void> }[] = [];

    /** A worker process started the way production starts it: real probe, real config, real delivery loop. */
    async function boot() {
      const port = await freePort();
      const config = loadRuntimeConfig({
        ...WORKER_ENV,
        DATABASE_URL: url,
        PORT: String(port),
      } as NodeJS.ProcessEnv);
      const sink: LogLine[] = [];
      const base = buildRuntimeCore(config);
      const disconnected = deferred();
      const registry = new HealthRegistry();
      const core = {
        ...base,
        logger: recordingLogger(sink),
        health: registry,
        distributedLock: { acquire: async () => ({ release: async () => undefined }) },
        redis: { ...base.redis, disconnect: async () => undefined },
        kafka: {
          consumer: () => {
            throw new Error("no broker under EVENT_TRANSPORT=postgres");
          },
          producer: () => ({
            connect: async () => undefined,
            disconnect: async () => undefined,
            send: async () => undefined,
            on: () => undefined,
            events: { DISCONNECT: "producer.disconnect" },
          }),
          admin: () => ({ connect: async () => undefined, disconnect: async () => undefined }),
        },
        prisma: new Proxy(base.prisma, {
          get(target, property) {
            if (property === "$disconnect") {
              return async () => {
                await target.$disconnect();
                disconnected.resolve();
              };
            }
            const value: unknown = Reflect.get(target, property, target);
            return typeof value === "function"
              ? (value as (...args: unknown[]) => unknown).bind(target)
              : value;
          },
        }),
      } as unknown as RuntimeCore;

      const shutdowns: (() => void)[] = [];
      let stopRequested = false;
      const once = vi.spyOn(process, "once").mockImplementation(((
        event: string,
        listener: () => void,
      ) => {
        if (event === "SIGTERM" || event === "SIGINT") shutdowns.push(listener);
        return process;
      }) as never);
      try {
        await startWorker(config, core);
      } finally {
        once.mockRestore();
      }
      const http = async (path: string) => {
        const response = await fetch(`http://127.0.0.1:${port}${path}`);
        return { status: response.status, body: await response.text() };
      };
      const worker = {
        logs: sink,
        readyz: () => http("/readyz"),
        healthz: () => http("/healthz"),
        /** The worker's own SIGTERM handler: health server, sweeps, reconciler, delivery drain, database. */
        async stop(): Promise<void> {
          if (stopRequested) return;
          stopRequested = true;
          shutdowns[0]?.();
          await Promise.race([
            disconnected.promise,
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error("worker shutdown did not finish")), 60_000),
            ),
          ]);
        },
      };
      running.push(worker);
      return worker;
    }

    const noEffectYet = async (world: Awaited<ReturnType<typeof queueWorld>>) => {
      const groups = [INVENTORY_SHIPMENT_COMMIT_GROUP, INVENTORY_CANCEL_CLEANUP_GROUP];
      expect(
        await db.processedEvent.count({
          where: {
            consumerGroup: { in: [...groups, SHIPMENT_COMMIT_RECONCILE_GROUP] },
            messageId: { in: [world.dispatchRowId, world.cancelRowId, world.fulfilmentId] },
          },
        }),
      ).toBe(0);
      expect(await db.deadLetter.count({ where: { consumerGroup: { in: groups } } })).toBe(0);
      // a tenant-scoped COUNT(*): it selects no column, so it is safe while return_request_id is absent (variant 25i)
      expect(
        await db.inventoryAdjustment.count({
          where: { tenantId: world.order.tenantId, kind: "order_shipment" },
        }),
      ).toBe(0);
    };

    beforeAll(async () => {
      admin = createTestPrismaClient(databaseUrl);
      await admin.$executeRawUnsafe(`CREATE DATABASE "${dbName}"`);
      const target = new URL(databaseUrl ?? "");
      target.pathname = `/${dbName}`;
      url = target.toString();
      migrate();
      db = createTestPrismaClient(url);
      await ensureRlsProbeRole(db, RLS_TABLES);
      kit = createKit(db, serializer, tracked);
    }, 300_000);

    afterAll(async () => {
      await db.$disconnect();
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
      await admin.$disconnect();
    }, 120_000);

    beforeEach(() => {
      expect.hasAssertions();
    });

    afterEach(async () => {
      await Promise.allSettled(running.splice(0).map((worker) => worker.stop()));
    });

    it("the migrated disposable schema is READY for the real probe (proves the CHECK whitelist matches Postgres' own deparse text)", async () => {
      const status = await probeShipmentCommitSchema({ prisma: db } as unknown as RuntimeCore);

      expect(status).toEqual({ ready: true, missing: [] });
      const definitions = await db.$queryRaw<{ conname: string; definition: string }[]>`
          SELECT k.conname::text AS conname, pg_get_constraintdef(k.oid) AS definition
            FROM pg_constraint k JOIN pg_class t ON t.oid = k.conrelid
           WHERE t.relname = 'inventory_adjustments'
             AND k.conname IN ('inventory_adjustments_kind_check', 'inventory_adjustments_order_shipment_check')`;
      process.stdout.write(
        `inventory.shipment_commit.deparsed_checks ${JSON.stringify(definitions)}\n`,
      );
      expect(definitions).toHaveLength(2);
    }, 120_000);

    it.each(SCHEMA_VARIANTS)(
      "$name: the probe names it, the worker stays alive and unready, delivery never starts and the queued dispatch + cancellation rows stay pending",
      async (variant) => {
        await heal();
        try {
          await run(variant.statements);
          const world = await queueWorld();

          const status = await probeShipmentCommitSchema({ prisma: db } as unknown as RuntimeCore);
          const worker = await boot();
          // several relay intervals (200 ms) — a delivery loop would have settled both rows by now
          await new Promise((resolve) => setTimeout(resolve, 1_500));

          expect(status.ready).toBe(false);
          expect(status.missing).toEqual(variant.missing);
          expect((await worker.readyz()).status).toBe(503);
          expect((await worker.readyz()).body).toContain("inventory-shipment-commit-schema");
          expect((await worker.healthz()).status).toBe(200);
          expect(
            worker.logs.filter(
              (line) => line.message === "inventory.shipment_commit.schema_missing",
            ),
          ).toHaveLength(1);
          expect(
            worker.logs.some(
              (line) => line.message === "inventory.shipment_commit.delivery_withheld",
            ),
          ).toBe(true);
          expect(await rowStatuses([world.dispatchRowId, world.cancelRowId])).toEqual(
            expect.arrayContaining([
              { id: world.dispatchRowId, status: "pending", attempts: 0 },
              { id: world.cancelRowId, status: "pending", attempts: 0 },
            ]),
          );
          await noEffectYet(world);
          // projected read: `stockOf` would select inventory_adjustments.return_request_id, absent in variant (25i)
          expect(await kit.stockLevelOf(world.order)).toEqual({ onHand: 10, reserved: 5 });

          await worker.stop();
        } finally {
          await Promise.allSettled(running.splice(0).map((worker) => worker.stop()));
          await heal();
        }
      },
      180_000,
    );

    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const waitUntilPublished = (rowIds: readonly string[]) =>
      vi.waitFor(
        async () => {
          const settled = await rowStatuses(rowIds);
          expect(settled.map((row) => row.status)).toEqual(rowIds.map(() => "published"));
        },
        { timeout: 60_000, interval: 200 },
      );

    const deadLettersOf = (messageIds: readonly string[]) =>
      db.deadLetter.count({
        where: {
          consumerGroup: { in: [INVENTORY_SHIPMENT_COMMIT_GROUP, INVENTORY_CANCEL_CLEANUP_GROUP] },
          messageId: { in: [...messageIds] },
        },
      });

    const applySix = async (reordered = false) => {
      const kinds = reordered
        ? "'receive', 'adjust', 'transfer_out', 'transfer_in', 'order_return', 'order_shipment'"
        : "'receive', 'adjust', 'transfer_out', 'transfer_in', 'order_shipment', 'order_return'";
      await run([
        drop("inventory_adjustments_kind_check"),
        `ALTER TABLE ${LEDGER} ADD CONSTRAINT "inventory_adjustments_kind_check" CHECK ("kind" IN (${kinds}))`,
      ]);
    };
    it("six-kind catalog deparses exactly and the real probe is ready", async () => {
      await heal();
      try {
        await applySix();
        const rows = await db.$queryRaw<
          { definition: string }[]
        >`SELECT pg_get_constraintdef(k.oid) AS definition FROM pg_constraint k JOIN pg_class t ON t.oid = k.conrelid JOIN pg_namespace n ON n.oid = t.relnamespace WHERE n.nspname = 'inventory' AND t.relname = 'inventory_adjustments' AND k.conname = 'inventory_adjustments_kind_check'`;
        expect(rows).toHaveLength(1);
        process.stdout.write(
          `inventory.shipment_commit.deparsed_six_kind_check ${JSON.stringify(rows)}\n`,
        );
        expect(normalizeCheckDefinition(rows[0]?.definition ?? "")).toBe(
          normalizeCheckDefinition(KIND_CHECK_SIX_KINDS),
        );
        expect(await probeShipmentCommitSchema({ prisma: db } as unknown as RuntimeCore)).toEqual({
          ready: true,
          missing: [],
        });
      } finally {
        await heal();
      }
    }, 120_000);
    it("reordered six-kind real catalog is refused", async () => {
      await heal();
      try {
        await applySix(true);
        expect(await probeShipmentCommitSchema({ prisma: db } as unknown as RuntimeCore)).toEqual({
          ready: false,
          missing: ["check:kind"],
        });
      } finally {
        await heal();
      }
    }, 120_000);

    it("(24) schema ABSENT, truly pre-migration queued rows: withheld and unmarked with /readyz 503; after the migration ALONE (no stamp restored) the dispatch is acknowledged as pre_cutover with no shipment ledger row and the cancellation releases the reservation", async () => {
      await heal();
      // A world seeded while the schema exists, then the schema is taken away WITH its data: `dispatched_at` is the
      // cutover marker, so a dispatch that the old code persisted has no stamp. The migration cannot restore it and
      // nothing here does either — a pre-migration dispatch stays `pre_cutover` by the accepted no-backfill rule.
      const world = await queueWorld();
      await run(REGRESS);

      const status = await probeShipmentCommitSchema({ prisma: db } as unknown as RuntimeCore);
      const absent = await boot();
      await sleep(1_500);

      expect(status.ready).toBe(false);
      expect([...status.missing].sort()).toEqual(
        [
          "check:kind",
          "check:order_shipment",
          "column:fulfillment.fulfillment_orders.dispatched_at",
          "column:fulfillment.fulfillment_orders.manual_carrier_name",
          "column:fulfillment.fulfillment_orders.tracking_url",
          "column:inventory.inventory_adjustments.fulfillment_order_id",
          "column:inventory.inventory_adjustments.order_ref",
          RETURN_COLUMN_ITEM,
          REFUND_COLUMN_ITEM,
          "index:unique",
        ].sort(),
      );
      expect((await absent.readyz()).status).toBe(503);
      expect((await absent.healthz()).status).toBe(200);
      expect(await rowStatuses([world.dispatchRowId, world.cancelRowId])).toEqual(
        expect.arrayContaining([
          { id: world.dispatchRowId, status: "pending", attempts: 0 },
          { id: world.cancelRowId, status: "pending", attempts: 0 },
        ]),
      );
      expect(
        absent.logs.filter((line) =>
          line.message.startsWith("inventory.shipment_commit.reconcile"),
        ),
      ).toEqual([]);
      await absent.stop();
      await noEffectYet(world);

      // the owner's migration — and NOTHING else — then a restart
      migrate();
      const ready = await boot();
      await waitUntilPublished([world.dispatchRowId, world.cancelRowId]);

      expect((await ready.readyz()).status).toBe(200);
      expect(
        ready.logs.filter((line) => line.message === "inventory.shipment_commit.schema_missing"),
      ).toEqual([]);
      // the dispatch event was ACKNOWLEDGED (marker, no dead letter) but is intentionally not a stock effect
      expect(
        await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [world.dispatchRowId]),
      ).toHaveLength(1);
      expect(
        ready.logs.filter(
          (line) =>
            line.level === "warn" &&
            line.message === "inventory.shipment_commit.pre_cutover" &&
            line.fields["fulfillmentOrderId"] === world.fulfilmentId,
        ),
      ).toHaveLength(1);
      expect(await kit.ledgerOf(world.order.tenantId, world.fulfilmentId)).toEqual([]);
      // the cancellation found no committed shipment and released everything the order still held (old behaviour)
      expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [world.cancelRowId])).toHaveLength(
        1,
      );
      expect(await kit.stockOf(world.order)).toMatchObject({ onHand: 10, reserved: 0 });
      expect((await kit.stockOf(world.order)).ledger).toEqual([]);
      expect(await deadLettersOf([world.dispatchRowId, world.cancelRowId])).toBe(0);
      // the reconciler runs behind the ready probe and does not invent a ledger row for an unstamped dispatch
      await vi.waitFor(
        () =>
          expect(
            ready.logs.some((line) => line.message === "inventory.shipment_commit.reconcile"),
          ).toBe(true),
        { timeout: 30_000, interval: 100 },
      );
      expect(await kit.ledgerOf(world.order.tenantId, world.fulfilmentId)).toEqual([]);
      expect(await kit.stockOf(world.order)).toMatchObject({ onHand: 10, reserved: 0 });
      await ready.stop();
    }, 300_000);

    it("(26) partial schema (25a: columns + CHECKs present, unique index missing): THIS world's queued dispatch and cancellation stay pending, then recover exactly once after the missing index is repaired, and a replay + restart change nothing", async () => {
      await heal();
      await db.$executeRawUnsafe(`DROP INDEX "inventory"."${ONCE_INDEX}"`);
      // stamped by the real hand-off: the columns exist, so the dispatch carries its cutover marker
      const world = await queueWorld();
      // plus a dispatch with NO cancellation behind it: its stock effect can only come from the dispatch consumer
      // (the cancellation cleanup of `world` also commits a stamped dispatch, so `world` alone cannot tell them apart)
      const solo = await queueDispatchOnly();
      const rows = [world.dispatchRowId, world.cancelRowId, solo.dispatchRowId];

      const status = await probeShipmentCommitSchema({ prisma: db } as unknown as RuntimeCore);
      const withheld = await boot();
      await sleep(1_500);

      expect(status).toEqual({ ready: false, missing: ["index:unique"] });
      expect((await withheld.readyz()).status).toBe(503);
      expect(await rowStatuses(rows)).toEqual(
        expect.arrayContaining([
          { id: world.dispatchRowId, status: "pending", attempts: 0 },
          { id: world.cancelRowId, status: "pending", attempts: 0 },
          { id: solo.dispatchRowId, status: "pending", attempts: 0 },
        ]),
      );
      await withheld.stop();
      await noEffectYet(world);
      expect(await kit.stockOf(world.order)).toMatchObject({ onHand: 10, reserved: 5 });
      expect(await kit.stockOf(solo.order)).toMatchObject({ onHand: 10, reserved: 5 });
      expect((await kit.stockOf(solo.order)).ledger).toEqual([]);
      expect(await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [solo.dispatchRowId])).toEqual([]);

      // repair exactly the missing object (no data is touched), restart the real worker
      await db.$executeRawUnsafe(
        `CREATE UNIQUE INDEX "${ONCE_INDEX}" ON ${LEDGER} ("tenant_id", "fulfillment_order_id", "item_id") WHERE "kind" = 'order_shipment'`,
      );
      expect(await probeShipmentCommitSchema({ prisma: db } as unknown as RuntimeCore)).toEqual({
        ready: true,
        missing: [],
      });
      const ready = await boot();
      await waitUntilPublished(rows);

      const effects = async () => {
        const stock = await kit.stockOf(world.order);
        expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
        expect(stock.ledger).toHaveLength(1);
        expect(stock.ledger[0]).toMatchObject({
          kind: "order_shipment",
          delta: -3,
          fulfillmentOrderId: world.fulfilmentId,
          orderRef: world.order.orderId,
        });
        expect(
          await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [world.dispatchRowId]),
        ).toHaveLength(1);
        expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [world.cancelRowId])).toHaveLength(
          1,
        );
        // each group holds its OWN row's marker only (no cross-group marker for the other event)
        expect(await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [world.cancelRowId])).toEqual([]);
        expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [world.dispatchRowId])).toEqual(
          [],
        );
        // the dispatch with no cancellation: shipped 3 of 5 reserved by the dispatch consumer alone, 2 still reserved
        const alone = await kit.stockOf(solo.order);
        expect(alone).toMatchObject({ onHand: 7, reserved: 2 });
        expect(alone.ledger).toHaveLength(1);
        expect(alone.ledger[0]).toMatchObject({ delta: -3, fulfillmentOrderId: solo.fulfilmentId });
        expect(
          await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [solo.dispatchRowId]),
        ).toHaveLength(1);
        expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [solo.dispatchRowId])).toEqual([]);
        expect(await deadLettersOf(rows)).toBe(0);
        return { stock, alone };
      };
      expect((await ready.readyz()).status).toBe(200);
      const settled = await effects();
      // the reconciler also runs behind the ready probe: the ledgered dispatch is not a candidate
      await vi.waitFor(
        () =>
          expect(
            ready.logs.some((line) => line.message === "inventory.shipment_commit.reconcile"),
          ).toBe(true),
        { timeout: 30_000, interval: 100 },
      );
      expect(
        await kit.markers(SHIPMENT_COMMIT_RECONCILE_GROUP, [world.fulfilmentId, solo.fulfilmentId]),
      ).toEqual([]);
      await ready.stop();

      // REPLAY + RESTART: both events are delivered again (a relay that died before recording publication)
      await db.outboxEntry.updateMany({
        where: { id: { in: rows } },
        data: { status: "pending", publishedAt: null },
      });
      const restarted = await boot();
      await waitUntilPublished(rows);
      await sleep(1_000);

      const replayed = await effects();
      expect(replayed.stock.version).toBe(settled.stock.version);
      expect(replayed.alone.version).toBe(settled.alone.version);
      expect(
        restarted.logs.filter((line) => line.message === "inventory.shipment_commit.duplicate"),
      ).toEqual([]); // both ids are inbox hits: the coordinator was never reached again
      await restarted.stop();
    }, 300_000);

    // Run after the four-kind regression: a ready worker can drain earlier pending shipment events.
    it("six-kind worker is ready and delivers queued dispatch and cancellation exactly once", async () => {
      await heal();
      try {
        await applySix();
        const world = await queueWorld();
        const solo = await queueDispatchOnly();
        const rows = [world.dispatchRowId, world.cancelRowId, solo.dispatchRowId];
        const worker = await boot();
        await waitUntilPublished(rows);
        expect((await worker.readyz()).status).toBe(200);
        expect(
          worker.logs.filter((line) => line.message === "inventory.shipment_commit.schema_missing"),
        ).toEqual([]);
        const stock = await kit.stockOf(world.order);
        expect(stock).toMatchObject({ onHand: 7, reserved: 0 });
        expect(stock.ledger).toHaveLength(1);
        expect(stock.ledger[0]).toMatchObject({
          kind: "order_shipment",
          delta: -3,
          fulfillmentOrderId: world.fulfilmentId,
          orderRef: world.order.orderId,
        });
        expect(
          await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [world.dispatchRowId]),
        ).toHaveLength(1);
        expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [world.cancelRowId])).toHaveLength(
          1,
        );
        expect(await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [world.cancelRowId])).toEqual([]);
        expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [world.dispatchRowId])).toEqual(
          [],
        );
        const alone = await kit.stockOf(solo.order);
        expect(alone).toMatchObject({ onHand: 7, reserved: 2 });
        expect(alone.ledger).toHaveLength(1);
        expect(alone.ledger[0]).toMatchObject({
          kind: "order_shipment",
          delta: -3,
          fulfillmentOrderId: solo.fulfilmentId,
          orderRef: solo.order.orderId,
        });
        expect(
          await kit.markers(INVENTORY_SHIPMENT_COMMIT_GROUP, [solo.dispatchRowId]),
        ).toHaveLength(1);
        expect(await kit.markers(INVENTORY_CANCEL_CLEANUP_GROUP, [solo.dispatchRowId])).toEqual([]);
        expect(await deadLettersOf(rows)).toBe(0);
        await worker.stop();
      } finally {
        await Promise.allSettled(running.splice(0).map((worker) => worker.stop()));
        await heal();
      }
    }, 180_000);

    it("delivery stop DRAINS: stop() resolves only after the pass in flight finished and settled its row", async () => {
      await heal();
      const tenantId = crypto.randomUUID();
      const rowId = crypto.randomUUID();
      const topic = "t3c.drain.v1";
      await db.$transaction((tx) =>
        new PrismaOutboxStore(db).append(
          [
            {
              id: rowId,
              topic,
              key: crypto.randomUUID(),
              contentType: "application/json",
              payload: new Uint8Array([123, 125]),
              headers: { messageId: rowId, type: "t3c.drain", eventVersion: "1", tenantId },
              status: "pending",
              createdAt: new Date().toISOString(),
              publishedAt: null,
            },
          ],
          tx,
        ),
      );
      const entered = deferred();
      const gate = deferred();
      let finished = false;
      const slow: DirectConsumer = {
        topic,
        consumerGroup: "t3c.drain",
        deliver: async () => {
          entered.resolve();
          await gate.promise;
          finished = true;
        },
        deadLetter: async () => undefined,
      };
      const core = {
        prisma: db,
        clock,
        logger: recordingLogger([]),
        config: { OUTBOX_RELAY_INTERVAL_MS: 50, OUTBOX_RELAY_BATCH_SIZE: 100 },
        distributedLock: { acquire: async () => ({ release: async () => undefined }) },
        metrics: {
          recordOutboxPublished: () => undefined,
          recordOutboxRelayFailure: () => undefined,
        },
      } as unknown as RuntimeCore;
      const delivery = startOutboxDelivery(core, [slow]);

      await entered.promise;
      let stopped = false;
      const stopping = delivery.stop().then(() => {
        stopped = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(stopped).toBe(false); // a timer stop alone would already have resolved
      expect(finished).toBe(false);

      gate.resolve();
      await stopping;

      expect(finished).toBe(true);
      expect((await rowStatuses([rowId]))[0]?.status).toBe("published");
    }, 120_000);
  },
);

/** The reconciler's candidate statement, first page (no cursor), with the tenant and slice inlined for EXPLAIN. */
function candidateSql(tenantId: string, slice: number): string {
  return `
    SELECT fo.id, fo.dispatched_at FROM "fulfillment"."fulfillment_orders" fo
    WHERE fo.tenant_id = '${tenantId}' AND fo.dispatched_at IS NOT NULL
      AND (NULL::timestamp IS NULL
           OR (fo.dispatched_at, fo.id) > (NULL::timestamp, NULL::uuid))
      AND NOT EXISTS (SELECT 1 FROM "inventory"."inventory_adjustments" a
                       WHERE a.tenant_id = fo.tenant_id AND a.kind = 'order_shipment'
                         AND a.fulfillment_order_id = fo.id)
      AND NOT EXISTS (SELECT 1 FROM "platform"."inbox_processed_events" p
                       WHERE p.consumer_group = 'inventory.shipment-commit.reconcile'
                         AND p.message_id = fo.id)
    ORDER BY fo.dispatched_at ASC, fo.id ASC LIMIT ${slice}`;
}
