import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { lockOrderForStock, type Database, type TransactionClient } from "@platform/db";
import {
  createTestPrismaClient,
  ensureRlsProbeRole,
  runWithRlsEnforced,
} from "@platform/db/testing";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import {
  PrismaFulfillmentOrderRepository,
  wireFulfillment,
  type FulfillmentController,
  type OrderLineFact,
  type OrderLinesPort,
} from "@platform/fulfillment";
import {
  CommitFulfillmentStock,
  ReleaseOrderReservations,
  RestockReturnedItems,
  wireInventory,
  type InventoryAdjustmentLog,
  type InventoryItemRepository,
} from "@platform/inventory";
import { PrismaOrderRepository } from "@platform/orders";
import {
  wireReturns,
  type PaymentsPort,
  type ReturnsController,
  type ReturnStockPort,
} from "@platform/returns";
import { ConcurrencyError } from "@platform/utils";
import { OrderStockCleanup } from "./order-stock-cleanup";
import {
  OrderShipmentSettlement,
  PrismaOrderShipmentSettlementReader,
  SHIPMENT_COMMIT_RECONCILE_GROUP,
} from "./order-shipment-settlement";
import { ReturnAcceptPreviewProducer } from "./return-accept-preview";
import { ReturnRestockCoordinator } from "./return-restock-coordinator";
import { PrismaWarehouseNameReader } from "./warehouse-names";
import { PrismaOrderRefAliasReader, ReturnOrderFactsAdapter } from "./returns-order-facts.adapter";

/**
 * Wave 3b-1b-3 / T3b (R2.2): the REAL wired Returns graph (accept use case -> `ReturnRestockCoordinator` -> Inventory's
 * returns restock, the settlement read, the Orders/Fulfilment reads and the Returns repository) on a real PostgreSQL,
 * every Returns transaction running as the NOBYPASSRLS probe role with the tenant scope applied by the unit of work.
 * Stock, reservations, orders and fulfilments are seeded through the production use cases (`receive`, `reserve`,
 * `create`, `markShipped`, the dispatch commit); the superuser connection is used only to seed and to read the truth
 * back. Failure injection wraps the REAL transaction client / stores at the chosen step and always fails AFTER the
 * write it names, so a rollback has something to undo; every failure case compares the whole persisted state with the
 * baseline taken before the call. HONESTLY GATED on `DATABASE_URL_TEST` (CI's disposable Postgres; never Supabase): a
 * skipped run proves nothing, the lead reads the executed counts from CI.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

const TABLES = [
  { schema: "orders", table: "orders" },
  { schema: "orders", table: "order_events" },
  { schema: "orders", table: "order_items" },
  { schema: "orders", table: "order_shipping_addresses" },
  { schema: "fulfillment", table: "fulfillment_orders" },
  { schema: "fulfillment", table: "fulfillment_attempts" },
  { schema: "inventory", table: "inventory_items" },
  { schema: "inventory", table: "reservations" },
  { schema: "inventory", table: "inventory_adjustments" },
  { schema: "inventory", table: "warehouses" },
  { schema: "returns", table: "return_requests" },
  { schema: "returns", table: "return_attempts" },
  { schema: "platform", table: "outbox" },
  { schema: "platform", table: "inbox_processed_events" },
] as const;

const ids = { generate: () => crypto.randomUUID() };
const clock = { now: () => new Date() };
const LIVE_COMMIT_GROUP = "inventory.shipment-commit";
const ACTOR = "staff-itest";

type Body = Record<string, unknown>;
interface Response {
  readonly status: number;
  readonly body: unknown;
}
const bodyOf = (response: Response, status: number): Body => {
  if (response.status !== status) {
    throw new Error(
      `expected HTTP ${status}, got ${response.status}: ${JSON.stringify(response.body)}`,
    );
  }
  return response.body as Body;
};

/** Hooks run on the REAL transaction client's delegate methods (`"returnRequest.updateMany"`), after the write. */
interface Hook {
  before?: (args: unknown[]) => Promise<void> | void;
  after?: (args: unknown[]) => Promise<void> | void;
}

function faultyTx(tx: TransactionClient, hooks: Readonly<Record<string, Hook>>): TransactionClient {
  return new Proxy(tx, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof property !== "string" || typeof value !== "object" || value === null) {
        return typeof value === "function"
          ? (value as (...args: unknown[]) => unknown).bind(target)
          : value;
      }
      return new Proxy(value, {
        get(delegate, method) {
          const member: unknown = Reflect.get(delegate, method, delegate);
          if (typeof member !== "function" || typeof method !== "string") return member;
          const hook = hooks[`${property}.${method}`];
          return async (...args: unknown[]) => {
            await hook?.before?.(args);
            const out = await (member as (...a: unknown[]) => unknown).apply(delegate, args);
            await hook?.after?.(args);
            return out;
          };
        },
      });
    },
  });
}

/** The failure seams of one accept; reset before every case. */
interface Controls {
  /** Builds the per-attempt hooks (attempt is 1-based). */
  hooks: ((attempt: number) => Record<string, Hook>) | null;
  /** The Nth `claimOrderReturn` of an attempt answers `false` (a lost claim) without writing. */
  loseClaimAt: number | null;
  /** How many transactions the Returns unit of work opened since the reset. */
  attempts: number;
  claims: number;
}

interface LineSpec {
  /** The order line's quantity. */
  readonly quantity: number;
  /** One stock row (warehouse) per entry; default: a single row with 10 on hand and the whole line reserved. */
  readonly rows?: readonly { readonly onHand: number; readonly reserve: number }[];
  /** Reuse another line's product, variant and rows (the repeated-SKU case): nothing is seeded for this line. */
  readonly stockOf?: number;
  /** Same product as another line but its OWN variant and stock (the proven-unrelated-variant case). */
  readonly sameProductAs?: number;
}

interface SeededLine {
  readonly lineId: string;
  readonly productId: string;
  readonly variantId: string;
  readonly rows: readonly { readonly itemId: string; readonly warehouseId: string }[];
}
interface SeededOrder {
  readonly tenantId: string;
  readonly orderId: string;
  readonly lines: readonly SeededLine[];
}

describe.runIf(Boolean(databaseUrl))("return restock coordinator on a real database (R2.2)", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 120_000 });
  let prisma: Database;
  let returns: ReturnsController;
  let inventory: ReturnType<typeof wireInventory>;
  let fulfillment: FulfillmentController;
  let cleanup: OrderStockCleanup;
  const serializer = new InMemoryEventSerializer();
  const tracked = { tenants: new Set<string>(), fulfilments: new Set<string>() };
  const paymentsCalls: string[] = [];
  const controls: Controls = { hooks: null, loseClaimAt: null, attempts: 0, claims: 0 };
  const newTenant = (): string => crypto.randomUUID();

  const orderLines: OrderLinesPort = {
    async linesOfInTx(orderRef, tenantId, tx): Promise<readonly OrderLineFact[] | null> {
      const items = await (tx as TransactionClient).orderItem.findMany({
        where: { tenantId, orderId: orderRef },
      });
      if (items.length === 0) return null;
      return items.map((item) => ({
        orderItemRef: item.id,
        productRef: item.productRef,
        variantRef: item.variantRef,
        quantity: item.quantity,
      }));
    },
  };

  beforeAll(async () => {
    prisma = createTestPrismaClient(databaseUrl);
    await ensureRlsProbeRole(prisma, TABLES);
    inventory = wireInventory({ serializer, idGenerator: ids, clock, prisma });
    fulfillment = wireFulfillment({
      serializer,
      idGenerator: ids,
      clock,
      prisma,
      orderLines,
      partialFulfillmentEnabled: true,
    }).fulfillment;

    // read-only use: the coordinator and the dispatch commit never write an order, so no outbox is needed here
    const orderRepository = new PrismaOrderRepository({
      prisma,
      outbox: undefined as never,
      context: undefined as never,
    });
    const fulfilmentRepository = new PrismaFulfillmentOrderRepository({
      prisma,
      outbox: undefined as never,
      context: undefined as never,
    } as never);
    const lockOrder = (tx: unknown, tenantId: string, orderId: string) =>
      lockOrderForStock(tx as TransactionClient, tenantId, orderId);

    // the dispatch commit (what the live consumer / reconciler run), used only to SEED a settled deduction
    const commit = new CommitFulfillmentStock({
      items: inventory.inventoryItemRepository,
      adjustments: inventory.adjustmentLog,
      tenantUnitOfWork: inventory.tenantUnitOfWork,
      idGenerator: ids,
      clock,
      newHistoryId: () => crypto.randomUUID(),
      lockOrder: async (tx, tenantId, orderRef) => {
        await lockOrderForStock(tx as TransactionClient, tenantId, orderRef);
      },
    });
    cleanup = new OrderStockCleanup({
      fulfilments: fulfilmentRepository,
      orders: orderRepository,
      ledger: inventory.adjustmentLog,
      commit,
      release: new ReleaseOrderReservations({
        items: inventory.inventoryItemRepository,
        idGenerator: ids,
        clock,
      }),
      lockOrder,
    });

    // The failure seams wrap the REAL stores; with every control unset they delegate untouched.
    const items: InventoryItemRepository = inventory.inventoryItemRepository;
    const adjustments = Object.create(inventory.adjustmentLog) as InventoryAdjustmentLog;
    adjustments.claimOrderReturn = (entry, tenantId, tx) => {
      controls.claims += 1;
      if (controls.loseClaimAt !== null && controls.claims === controls.loseClaimAt) {
        return Promise.resolve(false);
      }
      return inventory.adjustmentLog.claimOrderReturn(entry, tenantId, tx);
    };
    const restock = new RestockReturnedItems({
      items,
      adjustments,
      idGenerator: ids,
      clock,
      newHistoryId: () => crypto.randomUUID(),
    });
    const settlement = new OrderShipmentSettlement({
      fulfilments: fulfilmentRepository,
      settlement: new PrismaOrderShipmentSettlementReader(),
    });
    const coordinator: ReturnStockPort = new ReturnRestockCoordinator({
      lockOrder,
      restock,
      preview: new ReturnAcceptPreviewProducer({
        restock,
        settlement,
        orders: orderRepository,
        warehouseNames: new PrismaWarehouseNameReader(),
      }),
      orders: orderRepository,
      settlement,
      warehouseNames: new PrismaWarehouseNameReader(),
    });
    const payments = new Proxy(
      {},
      {
        get: (_target, name) => () => {
          paymentsCalls.push(String(name));
          return Promise.reject(new Error("Payments must never be called by an accept"));
        },
      },
    ) as unknown as PaymentsPort;

    returns = wireReturns({
      prisma,
      serializer,
      idGenerator: ids,
      clock,
      orders: new ReturnOrderFactsAdapter({
        lockOrder,
        orders: orderRepository,
        fulfilments: fulfilmentRepository,
        ledger: inventory.adjustmentLog,
        aliases: new PrismaOrderRefAliasReader(),
      }),
      stock: coordinator,
      paymentsPort: payments,
      // every run: one tenant-scoped RLS-enforced transaction, as production, with the failure hooks on its client
      tenantUnitOfWork: {
        run: (tenantId, work) =>
          runWithRlsEnforced(prisma, tenantId, TABLES, (tx) => {
            controls.attempts += 1;
            controls.claims = 0;
            const hooks = controls.hooks?.(controls.attempts) ?? {};
            return work(faultyTx(tx, hooks));
          }),
      },
    }).returns;
  });

  beforeEach(() => {
    expect.hasAssertions();
    controls.hooks = null;
    controls.loseClaimAt = null;
    controls.attempts = 0;
    controls.claims = 0;
    paymentsCalls.length = 0;
  });

  afterAll(async () => {
    const tenants = [...tracked.tenants];
    await prisma.returnAttempt.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.returnRequest.deleteMany({ where: { tenantId: { in: tenants } } });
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
    await prisma.processedEvent.deleteMany({
      where: {
        consumerGroup: { in: [SHIPMENT_COMMIT_RECONCILE_GROUP, LIVE_COMMIT_GROUP] },
        messageId: { in: [...tracked.fulfilments] },
      },
    });
    await prisma.$disconnect();
  });

  // ---------------------------------------------------------------------------------------------- seeding

  /** An open order, one line per spec, its stock received and reserved through the production use cases. */
  async function seedOrder(tenantId: string, specs: readonly LineSpec[]): Promise<SeededOrder> {
    tracked.tenants.add(tenantId);
    const orderId = crypto.randomUUID();
    await prisma.order.create({
      data: {
        id: orderId,
        tenantId,
        orderNumber: `T3B-${orderId.slice(0, 8)}`,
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
      const shared = spec.stockOf === undefined ? undefined : lines[spec.stockOf];
      const sameProduct = spec.sameProductAs === undefined ? undefined : lines[spec.sameProductAs];
      const productId = shared?.productId ?? sameProduct?.productId ?? crypto.randomUUID();
      const variantId = shared?.variantId ?? crypto.randomUUID();
      const rowSpecs = spec.rows ?? [{ onHand: 10, reserve: spec.quantity }];
      await prisma.orderItem.create({
        data: {
          id: lineId,
          tenantId,
          orderId,
          productRef: productId,
          name: "Item",
          unitPriceAmountMinor: 1000,
          quantity: spec.quantity,
          variantRef: variantId,
          sku: "SKU",
        },
      });
      const rows: { itemId: string; warehouseId: string }[] = [...(shared?.rows ?? [])];
      if (shared === undefined) {
        for (const row of rowSpecs) {
          const warehouseId = `wh-t3b-${crypto.randomUUID()}`;
          const received = bodyOf(
            await inventory.inventory.receive({
              tenantId,
              productId,
              warehouseId,
              variantId,
              quantity: row.onHand,
            }),
            200,
          );
          if (row.reserve > 0) {
            bodyOf(
              await inventory.inventory.reserve({
                tenantId,
                productId,
                warehouseId,
                variantId,
                quantity: row.reserve,
                reference: orderId,
              }),
              201,
            );
          }
          rows.push({ itemId: String(received["itemId"]), warehouseId });
        }
      }
      lines.push({ lineId, productId, variantId, rows });
    }
    return { tenantId, orderId, lines };
  }

  interface Pick {
    readonly line: number;
    readonly quantity: number;
    /** A legacy item without a line ref or variant. */
    readonly refless?: boolean;
  }

  async function createFulfilment(order: SeededOrder, picks: readonly Pick[]): Promise<string> {
    const items = picks.map((pick) => {
      const line = order.lines[pick.line];
      if (line === undefined) throw new Error("fixture: no such line");
      return pick.refless === true
        ? { productRef: line.productId, quantity: pick.quantity }
        : {
            productRef: line.productId,
            quantity: pick.quantity,
            orderItemRef: line.lineId,
            variantRef: line.variantId,
          };
    });
    const created = bodyOf(
      await fulfillment.create({ tenantId: order.tenantId, orderRef: order.orderId, items }),
      201,
    );
    const id = String(created["fulfillmentOrderId"]);
    tracked.fulfilments.add(id);
    return id;
  }

  /** The production manual hand-off: persists `shipment_dispatched` and stamps `dispatched_at` (stock NOT yet deducted). */
  async function dispatch(order: SeededOrder, picks: readonly Pick[]): Promise<string> {
    const id = await createFulfilment(order, picks);
    bodyOf(
      await fulfillment.markShipped({ tenantId: order.tenantId, fulfillmentOrderId: id }),
      200,
    );
    return id;
  }

  /** The dispatch commit: the stock deduction + the `order_shipment` ledger row of one dispatched fulfilment. */
  async function settle(order: SeededOrder, fulfilmentId: string): Promise<void> {
    const outcome = await runWithRlsEnforced(prisma, order.tenantId, TABLES, (tx) =>
      cleanup.commitDispatchedById(order.tenantId, fulfilmentId, tx),
    );
    if (!("result" in outcome))
      throw new Error(`fixture: dispatch commit skipped (${JSON.stringify(outcome)})`);
  }

  async function shipped(order: SeededOrder, picks: readonly Pick[]): Promise<string> {
    const id = await dispatch(order, picks);
    await settle(order, id);
    return id;
  }

  const marker = (group: string, fulfilmentId: string) =>
    prisma.processedEvent.create({
      data: { consumerGroup: group, messageId: fulfilmentId, processedAt: new Date() },
    });

  /** A return of the picked lines, driven to `inspection_completed` through the production use cases. */
  async function inspectedReturn(order: SeededOrder, picks: readonly Pick[]): Promise<string> {
    const { tenantId } = order;
    const created = bodyOf(
      await returns.create({
        tenantId,
        orderRef: order.orderId,
        items: picks.map((pick) => ({
          orderItemRef: order.lines[pick.line]?.lineId ?? "",
          quantity: pick.quantity,
          reasonCode: "defective",
        })),
      }),
      201,
    );
    const returnId = String(created["returnId"]);
    const base = { tenantId, returnId };
    bodyOf(await returns.decision({ ...base, approved: true }), 200);
    bodyOf(await returns.rma({ ...base, rmaNumber: `RMA-${returnId.slice(0, 6)}` }), 200);
    bodyOf(await returns.markReceived({ ...base, actorId: ACTOR }), 200);
    for (const pick of picks) {
      bodyOf(
        await returns.inspection({
          ...base,
          actorId: ACTOR,
          itemRef: order.lines[pick.line]?.lineId ?? "",
          confirmedQuantity: pick.quantity,
          passed: true,
        }),
        200,
      );
    }
    return returnId;
  }

  const restockItems = (order: SeededOrder, lines: readonly number[], itemId?: string) =>
    lines.map((index) => ({
      orderItemRef: order.lines[index]?.lineId ?? "",
      disposition: "restock",
      ...(itemId === undefined ? {} : { itemId }),
    }));

  const accept = (
    order: SeededOrder,
    returnId: string,
    items: readonly { orderItemRef: string; disposition: string; itemId?: string }[],
    tenantId: string = order.tenantId,
  ) => returns.acceptDecision({ tenantId, returnId, actorId: ACTOR, items });

  // ---------------------------------------------------------------------------------------------- read-back

  async function onHandOf(order: SeededOrder, line = 0, row = 0): Promise<number> {
    const itemId = order.lines[line]?.rows[row]?.itemId ?? "";
    const item = await prisma.inventoryItem.findFirst({
      where: { id: itemId, tenantId: order.tenantId },
    });
    return item?.onHand ?? -1;
  }

  const returnLedgerOf = (tenantId: string, returnId?: string) =>
    prisma.inventoryAdjustment.findMany({
      where: {
        tenantId,
        kind: "order_return",
        ...(returnId === undefined ? {} : { returnRequestId: returnId }),
      },
      orderBy: { id: "asc" },
    });

  /** EVERYTHING one tenant's accept can touch, in a deterministic order, for baseline comparison. */
  async function snapshot(tenantId: string) {
    const [returnRows, attempts, stock, reservations, ledger, outbox] = await Promise.all([
      prisma.returnRequest.findMany({ where: { tenantId }, orderBy: { id: "asc" } }),
      prisma.returnAttempt.findMany({ where: { tenantId }, orderBy: { id: "asc" } }),
      prisma.inventoryItem.findMany({ where: { tenantId }, orderBy: { id: "asc" } }),
      prisma.reservation.findMany({ where: { tenantId }, orderBy: { id: "asc" } }),
      prisma.inventoryAdjustment.findMany({ where: { tenantId }, orderBy: { id: "asc" } }),
      prisma.outboxEntry.findMany({ where: { tenantId }, orderBy: { id: "asc" } }),
    ]);
    return { returnRows, attempts, stock, reservations, ledger, outbox };
  }

  const outboxCount = async (tenantId: string, producer: string): Promise<number> =>
    prisma.outboxEntry.count({ where: { tenantId, producer } });

  // ---------------------------------------------------------------------------------------------- the matrix

  it("accepting a restock decision on a shipped order is ONE atomic commit: the return decision, the stock row, the order_return ledger row and BOTH outboxes", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 3 }]);
    await shipped(order, [{ line: 0, quantity: 3 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const before = await snapshot(order.tenantId);
    const onHandBefore = await onHandOf(order);
    const [returnsOutboxBefore, inventoryOutboxBefore] = await Promise.all([
      outboxCount(order.tenantId, "returns"),
      outboxCount(order.tenantId, "inventory"),
    ]);

    const response = await accept(order, returnId, restockItems(order, [0]));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: "items_accepted",
      replay: false,
      lines: [
        {
          orderItemRef: order.lines[0]?.lineId,
          disposition: "restock",
          requestedQuantity: 2,
          appliedQuantity: 2,
          outcome: "restocked",
          itemId: order.lines[0]?.rows[0]?.itemId,
          warehouseId: order.lines[0]?.rows[0]?.warehouseId,
        },
      ],
    });
    expect(await onHandOf(order)).toBe(onHandBefore + 2);
    const ledger = await returnLedgerOf(order.tenantId, returnId);
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({
      delta: 2,
      orderRef: order.orderId,
      returnRequestId: returnId,
      actorId: ACTOR,
      reason: "return_restock",
    });
    const after = await snapshot(order.tenantId);
    expect(after.returnRows[0]?.version).toBe((before.returnRows[0]?.version ?? -1) + 1);
    expect(after.returnRows[0]?.status).toBe("items_accepted");
    // BOTH outboxes moved in the same commit (the return's events and the stock row's InventoryAdjusted)
    expect(await outboxCount(order.tenantId, "returns")).toBeGreaterThan(returnsOutboxBefore);
    expect(await outboxCount(order.tenantId, "inventory")).toBeGreaterThan(inventoryOutboxBefore);
  });

  it("an order that never shipped answers no_recorded_deduction: the decision stands and not one unit of stock moves", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const stockBefore = await onHandOf(order);

    const response = await accept(order, returnId, restockItems(order, [0]));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      status: "items_accepted",
      lines: [
        {
          requestedQuantity: 2,
          appliedQuantity: 0,
          outcome: "no_recorded_deduction",
          itemId: null,
          warehouseId: null,
        },
      ],
    });
    expect(await onHandOf(order)).toBe(stockBefore);
    expect(await returnLedgerOf(order.tenantId)).toEqual([]);
  });

  it("the same return accepted again replays the STORED outcomes: no stock change, no second ledger row, no new outbox row", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const first = await accept(order, returnId, restockItems(order, [0]));
    expect(first.status).toBe(200);
    const settled = await snapshot(order.tenantId);

    const again = await accept(order, returnId, restockItems(order, [0]));

    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({
      replay: true,
      lines: [{ outcome: "restocked", appliedQuantity: 2 }],
    });
    expect(await snapshot(order.tenantId)).toEqual(settled);
  });

  it("accept vs reject: a rejected return writes no stock, and a rejected return can no longer be accepted (still no stock)", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const stockBefore = await onHandOf(order);

    const rejected = await returns.rejectItems({
      tenantId: order.tenantId,
      returnId,
      actorId: ACTOR,
    });
    expect(rejected.status).toBe(200);
    const settled = await snapshot(order.tenantId);
    const accepted = await accept(order, returnId, restockItems(order, [0]));

    expect(accepted.status).toBeGreaterThanOrEqual(400);
    expect(await onHandOf(order)).toBe(stockBefore);
    expect(await snapshot(order.tenantId)).toEqual(settled);
  });

  it("a pending sibling fulfilment of the SAME SKU answers 409 SHIPMENT_STOCK_PENDING with its id and writes nothing; the retry succeeds once its deduction committed", async () => {
    // one shared stock row, reserved for BOTH lines (2 + 3), so the sibling's own deduction can commit later
    const order = await seedOrder(newTenant(), [
      { quantity: 2, rows: [{ onHand: 10, reserve: 5 }] },
      { quantity: 3, stockOf: 0 },
    ]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const pending = await dispatch(order, [{ line: 1, quantity: 3 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const baseline = await snapshot(order.tenantId);

    const refused = await accept(order, returnId, restockItems(order, [0]));

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: "SHIPMENT_STOCK_PENDING",
      details: { fulfilmentIds: [pending] },
    });
    expect(await snapshot(order.tenantId)).toEqual(baseline);

    await settle(order, pending);
    const retried = await accept(order, returnId, restockItems(order, [0]));
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({ lines: [{ outcome: "restocked", appliedQuantity: 2 }] });
  });

  it("a legacy dispatched fulfilment without line refs could feed the pool, so it blocks too (unknown identity never excludes)", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }, { quantity: 1, stockOf: 0 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const legacy = await dispatch(order, [{ line: 1, quantity: 1, refless: true }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 1 }]);

    const refused = await accept(order, returnId, restockItems(order, [0]));

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: "SHIPMENT_STOCK_PENDING",
      details: { fulfilmentIds: [legacy] },
    });
  });

  it("a pending dispatch of a PROVEN unrelated variant of the same product does not block", async () => {
    const order = await seedOrder(newTenant(), [
      { quantity: 2 },
      { quantity: 1, sameProductAs: 0 },
    ]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    await dispatch(order, [{ line: 1, quantity: 1 }]); // another variant, never settled
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);

    const response = await accept(order, returnId, restockItems(order, [0]));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ lines: [{ outcome: "restocked", appliedQuantity: 2 }] });
  });

  it("a shipment ledger row spelled in another case is still the order's deduction (order-ref aliases through both adapters)", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    await prisma.$executeRaw`UPDATE "inventory"."inventory_adjustments"
      SET "order_ref" = upper("order_ref") WHERE "tenant_id" = ${order.tenantId} AND "kind" = 'order_shipment'`;
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);

    const response = await accept(order, returnId, restockItems(order, [0]));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ lines: [{ outcome: "restocked", appliedQuantity: 2 }] });
  });

  it("a dispatched fulfilment is settled by the RECONCILE marker alone (zero effect), but not by the live group's marker or another fulfilment's marker", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }, { quantity: 1, stockOf: 0 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const dispatched = await dispatch(order, [{ line: 1, quantity: 1 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);

    await marker(LIVE_COMMIT_GROUP, dispatched); // the live consumer's group: not the reconcile proof
    const wrongGroup = await accept(order, returnId, restockItems(order, [0]));
    expect(wrongGroup.status).toBe(409);
    expect(wrongGroup.body).toMatchObject({ code: "SHIPMENT_STOCK_PENDING" });

    const foreign = crypto.randomUUID();
    tracked.fulfilments.add(foreign);
    await marker(SHIPMENT_COMMIT_RECONCILE_GROUP, foreign); // a marker for some OTHER fulfilment
    const foreignMarker = await accept(order, returnId, restockItems(order, [0]));
    expect(foreignMarker.status).toBe(409);

    await marker(SHIPMENT_COMMIT_RECONCILE_GROUP, dispatched); // the reconciler finished it with no ledger effect
    const settled = await accept(order, returnId, restockItems(order, [0]));
    expect(settled.status).toBe(200);
    expect(settled.body).toMatchObject({ lines: [{ outcome: "restocked", appliedQuantity: 2 }] });
  });

  it("an order cancelled AFTER its dispatch committed is still restockable (the deduction is a ledger fact, the order lock never gates on open)", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    await prisma.orderEvent.create({
      data: {
        id: crypto.randomUUID(),
        tenantId: order.tenantId,
        orderId: order.orderId,
        type: "cancelled",
        occurredAt: new Date(),
      },
    });
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);

    const response = await accept(order, returnId, restockItems(order, [0]));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ lines: [{ outcome: "restocked", appliedQuantity: 2 }] });
  });

  it("two warehouses: the first accept answers 409 RESTOCK_LOCATION_REQUIRED with the candidates, a stale choice is refused again, the real choice restocks THAT row", async () => {
    const order = await seedOrder(newTenant(), [
      {
        quantity: 4,
        rows: [
          { onHand: 5, reserve: 2 },
          { onHand: 5, reserve: 2 },
        ],
      },
    ]);
    await shipped(order, [{ line: 0, quantity: 4 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 1 }]);
    const baseline = await snapshot(order.tenantId);
    const [first, second] = order.lines[0]?.rows ?? [];

    const ambiguous = await accept(order, returnId, restockItems(order, [0]));
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.body).toMatchObject({
      code: "RESTOCK_LOCATION_REQUIRED",
      details: {
        lines: [
          {
            orderItemRef: order.lines[0]?.lineId,
            candidates: expect.arrayContaining([
              expect.objectContaining({ itemId: first?.itemId, warehouseId: first?.warehouseId }),
              expect.objectContaining({ itemId: second?.itemId, warehouseId: second?.warehouseId }),
            ]) as unknown,
          },
        ],
      },
    });
    expect(await snapshot(order.tenantId)).toEqual(baseline);

    const stale = await accept(order, returnId, restockItems(order, [0], crypto.randomUUID()));
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "RESTOCK_LOCATION_REQUIRED" });
    expect(await snapshot(order.tenantId)).toEqual(baseline);

    const chosen = await accept(order, returnId, restockItems(order, [0], second?.itemId));
    expect(chosen.status).toBe(200);
    expect(chosen.body).toMatchObject({
      lines: [{ outcome: "restocked", appliedQuantity: 1, itemId: second?.itemId }],
    });
    expect(await onHandOf(order, 0, 1)).toBe(5 - 2 + 1);
    expect(await onHandOf(order, 0, 0)).toBe(5 - 2);
  });

  it("a repeated SKU across two lines, given in REVERSED order, is allocated in the return's persisted order and answered in the request's order", async () => {
    const order = await seedOrder(newTenant(), [
      { quantity: 2, rows: [{ onHand: 10, reserve: 5 }] },
      { quantity: 3, stockOf: 0 },
    ]);
    await shipped(order, [
      { line: 0, quantity: 2 },
      { line: 1, quantity: 3 },
    ]);
    const returnId = await inspectedReturn(order, [
      { line: 0, quantity: 2 },
      { line: 1, quantity: 3 },
    ]);
    const stockBefore = await onHandOf(order);

    const response = await accept(order, returnId, restockItems(order, [1, 0]));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      lines: [
        {
          orderItemRef: order.lines[1]?.lineId,
          requestedQuantity: 3,
          appliedQuantity: 3,
          outcome: "restocked",
        },
        {
          orderItemRef: order.lines[0]?.lineId,
          requestedQuantity: 2,
          appliedQuantity: 2,
          outcome: "restocked",
        },
      ],
    });
    expect(await onHandOf(order)).toBe(stockBefore + 5);
  });

  it("two DISTINCT eligible returns racing for the last deducted unit: one restocks it, the other is capped to a zero (never negative, never a second unit)", async () => {
    const order = await seedOrder(newTenant(), [
      { quantity: 2, rows: [{ onHand: 10, reserve: 1 }] },
    ]);
    await shipped(order, [{ line: 0, quantity: 1 }]); // only ONE unit was ever deducted
    const [a, b] = [
      await inspectedReturn(order, [{ line: 0, quantity: 1 }]),
      await inspectedReturn(order, [{ line: 0, quantity: 1 }]),
    ];
    const stockBefore = await onHandOf(order);

    const [first, second] = await Promise.all([
      accept(order, a, restockItems(order, [0])),
      accept(order, b, restockItems(order, [0])),
    ]);

    expect([first.status, second.status]).toEqual([200, 200]);
    const outcomes = [first, second].map(
      (r) => (r.body as { lines: { outcome: string; appliedQuantity: number }[] }).lines[0],
    );
    expect(outcomes.map((o) => o?.outcome).sort()).toEqual(["capped", "restocked"]);
    expect(outcomes.map((o) => o?.appliedQuantity).sort()).toEqual([0, 1]);
    expect(await onHandOf(order)).toBe(stockBefore + 1);
    expect(await returnLedgerOf(order.tenantId)).toHaveLength(1);
  });

  it("a manual stock change landing between the restock's read and its write loses the CAS, the attempt is retried on a FRESH transaction and both movements survive", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const stockBefore = await onHandOf(order);
    const line = order.lines[0];
    let interfered = false;
    controls.hooks = () => ({
      "inventoryItem.updateMany": {
        before: async () => {
          if (interfered) return;
          interfered = true;
          bodyOf(
            await inventory.inventory.receive({
              tenantId: order.tenantId,
              productId: line?.productId ?? "",
              warehouseId: line?.rows[0]?.warehouseId ?? "",
              variantId: line?.variantId ?? "",
              quantity: 4,
            }),
            200,
          );
        },
      },
    });

    const response = await accept(order, returnId, restockItems(order, [0]));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ lines: [{ outcome: "restocked", appliedQuantity: 2 }] });
    expect(controls.attempts).toBeGreaterThanOrEqual(2);
    expect(await onHandOf(order)).toBe(stockBefore + 4 + 2);
    expect(await returnLedgerOf(order.tenantId, returnId)).toHaveLength(1);
  });

  describe("every failure after a write rolls EVERYTHING back (versions, status, decision, attempts, both outboxes, levels, reservations, claims)", () => {
    interface Failure {
      readonly name: string;
      readonly arm: () => void;
    }
    const fail = (): never => {
      throw new Error("injected failure");
    };
    const nth = (n: number, run: () => void): (() => void) => {
      let calls = 0;
      return () => {
        calls += 1;
        if (calls === n) run();
      };
    };
    const failures: readonly Failure[] = [
      {
        name: "after the FIRST item save",
        arm: () => {
          const gate = nth(1, fail);
          controls.hooks = () => ({ "inventoryItem.updateMany": { after: gate } });
        },
      },
      {
        name: "at the SECOND ledger claim (a lost claim, L-A5)",
        arm: () => {
          controls.loseClaimAt = 2;
        },
      },
      {
        name: "after the final RETURN CAS write",
        arm: () => {
          controls.hooks = () => ({ "returnRequest.updateMany": { after: fail } });
        },
      },
      {
        name: "after the INVENTORY outbox append",
        arm: () => {
          controls.hooks = () => ({
            "outboxEntry.createMany": {
              after: (args) => {
                const data = (args[0] as { data: { producer?: string | null }[] }).data;
                if (data.some((row) => row.producer === "inventory")) fail();
              },
            },
          });
        },
      },
      {
        name: "after the RETURNS outbox append",
        arm: () => {
          controls.hooks = () => ({
            "outboxEntry.createMany": {
              after: (args) => {
                const data = (args[0] as { data: { producer?: string | null }[] }).data;
                if (data.some((row) => row.producer === "returns")) fail();
              },
            },
          });
        },
      },
    ];

    it.each(failures)(
      "$name: the call rejects, nothing is left behind, and the same call then succeeds",
      async ({ arm }) => {
        // two lines of two products: two stock rows are written, so a failure after the first leaves a half-write to undo
        const order = await seedOrder(newTenant(), [{ quantity: 2 }, { quantity: 2 }]);
        await shipped(order, [
          { line: 0, quantity: 2 },
          { line: 1, quantity: 2 },
        ]);
        const returnId = await inspectedReturn(order, [
          { line: 0, quantity: 2 },
          { line: 1, quantity: 2 },
        ]);
        const baseline = await snapshot(order.tenantId);
        arm();

        await expect(accept(order, returnId, restockItems(order, [0, 1]))).rejects.toBeInstanceOf(
          Error,
        );

        expect(await snapshot(order.tenantId)).toEqual(baseline);
        expect(paymentsCalls).toEqual([]);
        controls.hooks = null;
        controls.loseClaimAt = null;
        const retried = await accept(order, returnId, restockItems(order, [0, 1]));
        expect(retried.status).toBe(200);
        expect(retried.body).toMatchObject({ replay: false });
        expect(await returnLedgerOf(order.tenantId, returnId)).toHaveLength(2);
      },
    );
  });

  it("a retryable failure on every attempt is tried on five FRESH transactions, then propagates; nothing persisted, Payments never called", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const baseline = await snapshot(order.tenantId);
    controls.hooks = () => ({
      "returnRequest.updateMany": {
        after: () => {
          throw new ConcurrencyError("injected optimistic-lock failure");
        },
      },
    });

    await expect(accept(order, returnId, restockItems(order, [0]))).rejects.toBeInstanceOf(
      ConcurrencyError,
    );

    expect(controls.attempts).toBe(5);
    expect(await snapshot(order.tenantId)).toEqual(baseline);
    expect(paymentsCalls).toEqual([]);
  });

  it("a NON-retryable failure propagates on the first attempt: one transaction, nothing persisted, Payments never called", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const baseline = await snapshot(order.tenantId);
    controls.hooks = () => ({
      "returnRequest.updateMany": {
        after: () => {
          throw new Error("injected non-retryable failure");
        },
      },
    });

    await expect(accept(order, returnId, restockItems(order, [0]))).rejects.toThrow(
      "injected non-retryable failure",
    );

    expect(controls.attempts).toBe(1);
    expect(await snapshot(order.tenantId)).toEqual(baseline);
    expect(paymentsCalls).toEqual([]);
  });

  it("tenant B is denied: it cannot accept tenant A's return (not found), and tenant A's stock, ledger and outbox are untouched", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const tenantB = newTenant();
    tracked.tenants.add(tenantB);
    const baseline = await snapshot(order.tenantId);

    const denied = await accept(order, returnId, restockItems(order, [0]), tenantB);

    expect(denied.status).toBe(404);
    expect(await snapshot(order.tenantId)).toEqual(baseline);
    expect(await snapshot(tenantB)).toEqual({
      returnRows: [],
      attempts: [],
      stock: [],
      reservations: [],
      ledger: [],
      outbox: [],
    });
    // and the owner can still accept it afterwards
    const owner = await accept(order, returnId, restockItems(order, [0]));
    expect(owner.status).toBe(200);
  });
});
