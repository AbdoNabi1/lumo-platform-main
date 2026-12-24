import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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
  isValidAcceptPreview,
  wireReturns,
  type PaymentsPort,
  type ReturnListResult,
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
 * back, and — where a case needs a HISTORICAL shape the production use cases can no longer produce (a ref-less
 * fulfilment item, an upper-cased order alias, a legacy variant-less row) — to patch that one row, tenant-scoped, and to
 * read the stored shape back before it is used. Failure injection wraps the REAL transaction client / stores at the
 * chosen step and always fails AFTER the write it names, so a rollback has something to undo; every failure case compares
 * the whole persisted state with the baseline taken before the call. HONESTLY GATED on `DATABASE_URL_TEST` (CI's
 * disposable Postgres; never Supabase): a skipped run proves nothing, the lead reads the executed counts from CI.
 *
 * Normal fixtures use REAL UUID warehouses (the registry key and the Returns contract are UUIDs); the one case about a
 * legacy text location is explicit.
 */
const databaseUrl = process.env["DATABASE_URL_TEST"];

const TABLES = [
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

/** Hooks run on the REAL transaction client's delegate methods (`"returnRequest.updateMany"`), around the call. */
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

/** A distinguishable injected failure: every stage throws its OWN sentinel, never a bare `Error`. */
class Sentinel extends Error {
  constructor(readonly stage: string) {
    super(`injected failure: ${stage}`);
  }
}

/** The failure seams of one accept; reset BEFORE every measured accept (never counting the preparation). */
interface Controls {
  /** Builds the per-attempt hooks (attempt is 1-based, counted since the last reset). */
  hooks: ((attempt: number) => Record<string, Hook>) | null;
  /** The Nth `claimOrderReturn` of an attempt answers `false` (a lost claim) without writing. */
  loseClaimAt: number | null;
  /** The Nth `claimOrderReturn` of an attempt is delegated for REAL (a row inserted), then throws a sentinel. */
  failAfterClaimAt: number | null;
  /** The Nth `items.save` of an attempt resolves for REAL, then throws a sentinel. */
  failAfterSaveAt: number | null;
  /** Transactions the Returns unit of work opened since the reset. */
  attempts: number;
  /** The distinct underlying transaction objects of those attempts. */
  txs: Set<object>;
  /** How often each sentinel stage fired. */
  hits: Record<string, number>;
  /** Item ids of every claim, in call order. */
  claimed: string[];
}

interface RowSpec {
  readonly onHand: number;
  /** Reserved for THIS order at seed time (0 = stage the reservations later with `reserveRow`). */
  readonly reserve: number;
  /** An extra reservation under another reference: it survives every shipment of this order. */
  readonly foreignReserve?: number;
  /** Register the (UUID) warehouse with this name in the tenant registry; omitted = a UUID with NO registry row. */
  readonly registerName?: string;
  /** A legacy text location (`wh-legacy-…`) that Returns cannot represent. */
  readonly legacy?: boolean;
}

interface LineSpec {
  /** The order line's quantity. */
  readonly quantity: number;
  /** One stock row (warehouse) per entry; default: a single row with 10 on hand and the whole line reserved. */
  readonly rows?: readonly RowSpec[];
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
  const controls: Controls = {
    hooks: null,
    loseClaimAt: null,
    failAfterClaimAt: null,
    failAfterSaveAt: null,
    attempts: 0,
    txs: new Set(),
    hits: {},
    claimed: [],
  };
  // per-ATTEMPT counters keyed by the attempt's own transaction object (never a shared mutable counter)
  const claimsOf = new WeakMap<object, number>();
  const savesOf = new WeakMap<object, number>();
  const bump = (counters: WeakMap<object, number>, tx: unknown): number => {
    const key = tx as object;
    const next = (counters.get(key) ?? 0) + 1;
    counters.set(key, next);
    return next;
  };
  const sentinel = (stage: string): Sentinel => {
    controls.hits[stage] = (controls.hits[stage] ?? 0) + 1;
    return new Sentinel(stage);
  };
  const resetControls = (patch: Partial<Controls> = {}): void => {
    controls.hooks = null;
    controls.loseClaimAt = null;
    controls.failAfterClaimAt = null;
    controls.failAfterSaveAt = null;
    controls.attempts = 0;
    controls.txs = new Set();
    controls.hits = {};
    controls.claimed = [];
    paymentsCalls.length = 0;
    Object.assign(controls, patch);
  };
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
    const realItems = inventory.inventoryItemRepository;
    const items = Object.create(realItems) as InventoryItemRepository;
    items.save = async (item, tenantId, tx) => {
      await realItems.save(item, tenantId, tx);
      if (controls.failAfterSaveAt !== null && bump(savesOf, tx) === controls.failAfterSaveAt) {
        throw sentinel("after the FIRST items.save resolved");
      }
    };
    const adjustments = Object.create(inventory.adjustmentLog) as InventoryAdjustmentLog;
    adjustments.claimOrderReturn = async (entry, tenantId, tx) => {
      const nth = bump(claimsOf, tx);
      controls.claimed.push(entry.itemId.toLowerCase());
      if (controls.loseClaimAt === nth) return false;
      const claimed = await inventory.adjustmentLog.claimOrderReturn(entry, tenantId, tx);
      // the sentinel means "the REAL claim INSERTED its row": a conflicting (false) claim is never masked by it, it
      // goes down the real lost-claim path and fails the case that armed this stage
      if (controls.failAfterClaimAt === nth && claimed === true) {
        throw sentinel("after the SECOND REAL ledger claim");
      }
      return claimed;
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
            controls.txs.add(tx);
            const hooks = controls.hooks?.(controls.attempts) ?? {};
            return work(faultyTx(tx, hooks));
          }),
      },
    }).returns;
  });

  beforeEach(() => {
    expect.hasAssertions();
    resetControls();
  });

  // Payments is called POST-commit only and never by an accept: zero calls across every success AND every failure.
  afterEach(() => {
    expect(paymentsCalls).toEqual([]);
  });

  afterAll(async () => {
    const tenants = [...tracked.tenants];
    await prisma.returnAttempt.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.returnRequest.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.inventoryAdjustment.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.reservation.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.inventoryItem.deleteMany({ where: { tenantId: { in: tenants } } });
    await prisma.warehouse.deleteMany({ where: { tenantId: { in: tenants } } });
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
    // always at least one letter, so an upper-cased alias of it is a DISTINCT spelling
    const orderId = `a${crypto.randomUUID().slice(1)}`;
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
      const rowSpecs: readonly RowSpec[] = spec.rows ?? [{ onHand: 10, reserve: spec.quantity }];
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
          // a REAL UUID warehouse (the registry key and the Returns contract); legacy text only when asked for
          let warehouseId =
            row.legacy === true ? `wh-legacy-${crypto.randomUUID()}` : crypto.randomUUID();
          if (row.registerName !== undefined) {
            const registered = bodyOf(
              await inventory.warehouse.register({
                tenantId,
                code: `W-${crypto.randomUUID().slice(0, 8)}`,
                name: row.registerName,
              }),
              201,
            );
            warehouseId = String(registered["warehouseId"]);
          }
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
          if (row.foreignReserve !== undefined && row.foreignReserve > 0) {
            bodyOf(
              await inventory.inventory.reserve({
                tenantId,
                productId,
                warehouseId,
                variantId,
                quantity: row.foreignReserve,
                reference: crypto.randomUUID(),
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

  /** Reserves `quantity` of ONE stock row of a line for the order (staged seeding: one warehouse at a time). */
  async function reserveRow(
    order: SeededOrder,
    line: number,
    row: number,
    quantity: number,
  ): Promise<void> {
    const seeded = order.lines[line];
    const target = seeded?.rows[row];
    if (seeded === undefined || target === undefined) throw new Error("fixture: no such row");
    bodyOf(
      await inventory.inventory.reserve({
        tenantId: order.tenantId,
        productId: seeded.productId,
        warehouseId: target.warehouseId,
        variantId: seeded.variantId,
        quantity,
        reference: order.orderId,
      }),
      201,
    );
  }

  interface Shipment {
    readonly line: number;
    readonly quantity: number;
  }

  async function createFulfilment(order: SeededOrder, picks: readonly Shipment[]): Promise<string> {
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
    const created = bodyOf(
      await fulfillment.create({ tenantId: order.tenantId, orderRef: order.orderId, items }),
      201,
    );
    const id = String(created["fulfillmentOrderId"]);
    tracked.fulfilments.add(id);
    return id;
  }

  /** The production manual hand-off: persists `shipment_dispatched` and stamps `dispatched_at` (stock NOT yet deducted). */
  async function dispatch(order: SeededOrder, picks: readonly Shipment[]): Promise<string> {
    const id = await createFulfilment(order, picks);
    bodyOf(
      await fulfillment.markShipped({ tenantId: order.tenantId, fulfillmentOrderId: id }),
      200,
    );
    return id;
  }

  /**
   * The dispatch commit: the stock deduction + the `order_shipment` ledger row(s) of one dispatched fulfilment. A seed
   * that does not deduct EXACTLY the expected units is a broken fixture, never a silently vacuous precondition.
   */
  async function settle(order: SeededOrder, fulfilmentId: string, units: number) {
    const outcome = await runWithRlsEnforced(prisma, order.tenantId, TABLES, (tx) =>
      cleanup.commitDispatchedById(order.tenantId, fulfilmentId, tx),
    );
    if (!("result" in outcome))
      throw new Error(`fixture: dispatch commit skipped (${JSON.stringify(outcome)})`);
    const rows = await prisma.inventoryAdjustment.findMany({
      where: { tenantId: order.tenantId, kind: "order_shipment", fulfillmentOrderId: fulfilmentId },
      orderBy: { id: "asc" },
    });
    const deducted = rows.reduce((total, row) => total - row.delta, 0);
    if (deducted !== units) {
      throw new Error(
        `fixture: the dispatch commit deducted ${deducted} unit(s) in ${rows.length} ledger row(s), expected ${units}`,
      );
    }
    return rows;
  }

  async function shipped(order: SeededOrder, picks: readonly Shipment[]): Promise<string> {
    const id = await dispatch(order, picks);
    await settle(
      order,
      id,
      picks.reduce((total, pick) => total + pick.quantity, 0),
    );
    return id;
  }

  const marker = (group: string, fulfilmentId: string) =>
    prisma.processedEvent.create({
      data: { consumerGroup: group, messageId: fulfilmentId, processedAt: new Date() },
    });

  /** A return of the picked lines, driven to `inspection_completed` through the production use cases. */
  async function inspectedReturn(order: SeededOrder, picks: readonly Shipment[]): Promise<string> {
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

  /** The two-warehouse seed: stock A holds 2 deducted units, stock B holds 2 deducted units, each from its OWN shipment. */
  async function twoWarehouseOrder(registerFirst = false) {
    const order = await seedOrder(newTenant(), [
      {
        quantity: 4,
        rows: [
          { onHand: 5, reserve: 0, ...(registerFirst ? { registerName: "Cairo (t3b)" } : {}) },
          { onHand: 5, reserve: 0 },
        ],
      },
    ]);
    await reserveRow(order, 0, 0, 2); // ONLY warehouse A is reserved: the first dispatch can only deduct from A
    await shipped(order, [{ line: 0, quantity: 2 }]);
    await reserveRow(order, 0, 1, 2); // now ONLY warehouse B
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const [a, b] = order.lines[0]?.rows ?? [];
    const rows = await prisma.inventoryAdjustment.findMany({
      where: { tenantId: order.tenantId, kind: "order_shipment" },
      orderBy: { createdAt: "asc" },
    });
    // the exact shipment rows are asserted BEFORE the choices are tested: a mis-seeded deduction proves nothing
    expect(rows.map((row) => [row.itemId, row.delta])).toEqual([
      [a?.itemId, -2],
      [b?.itemId, -2],
    ]);
    return { order, a, b };
  }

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

  const previewOf = async (order: SeededOrder, returnId: string): Promise<unknown> => {
    const listed = await returns.listByOrder({
      tenantId: order.tenantId,
      orderRef: order.orderId,
      actorId: ACTOR,
    });
    return (bodyOf(listed, 200) as unknown as ReturnListResult).acceptPreviews[returnId];
  };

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
      warehouseId: order.lines[0]?.rows[0]?.warehouseId,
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
    expect((again.body as { lines: unknown }).lines).toEqual(
      (first.body as { lines: unknown }).lines,
    );
    expect(await snapshot(order.tenantId)).toEqual(settled);
  });

  it("a CHANGED intent for an already decided return is a 409 RETURN_DECISION_CONFLICT carrying the stored intent; nothing changes", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const first = await accept(order, returnId, restockItems(order, [0]));
    expect(first.status).toBe(200);
    const settled = await snapshot(order.tenantId);

    const changed = await accept(order, returnId, [
      { orderItemRef: order.lines[0]?.lineId ?? "", disposition: "discard" },
    ]);

    expect(changed.status).toBe(409);
    expect(changed.body).toMatchObject({ code: "RETURN_DECISION_CONFLICT" });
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

  it("accept RACING a rejection on the same inspected version: accept is paused before its final CAS, the rejection commits, the accept loses with the exact business-rule conflict and leaks no stock, ledger or inventory outbox", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const baseline = await snapshot(order.tenantId);
    const baselineOutbox = new Set(baseline.outbox.map((entry) => entry.id));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reachedCas!: () => void;
    const atCas = new Promise<void>((resolve) => {
      reachedCas = resolve;
    });
    const baselineAttempts = new Set(baseline.attempts.map((attempt) => attempt.id));
    // only the FIRST transaction of the measured window (the accept) is paused, immediately before its CAS write
    resetControls({
      hooks: (attempt): Record<string, Hook> =>
        attempt === 1
          ? {
              "returnRequest.updateMany": {
                before: async () => {
                  reachedCas();
                  await gate;
                },
              },
            }
          : {},
    });

    const losing = accept(order, returnId, restockItems(order, [0]));
    let winner: Awaited<ReturnType<typeof snapshot>>;
    try {
      await atCas;
      const rejection = await returns.rejectItems({
        tenantId: order.tenantId,
        returnId,
        actorId: ACTOR,
      });
      expect(rejection.status).toBe(200);
      // the winner's COMMITTED evidence, read on the independent connection while the accept is still paused
      winner = await snapshot(order.tenantId);
    } finally {
      release();
      await Promise.allSettled([losing]);
    }
    const lost = await losing;

    // exactly one winner (the rejection): one version step, rejected by ACTOR with no accept decision, ONE new failed
    // accept attempt and the rejection event alone
    expect(winner.returnRows).toHaveLength(1);
    expect(winner.returnRows[0]?.status).toBe("items_rejected");
    expect(winner.returnRows[0]?.version).toBe((baseline.returnRows[0]?.version ?? -1) + 1);
    expect(winner.returnRows[0]?.decision).toEqual({
      reject: { actorId: ACTOR, decidedAt: expect.any(String) as unknown },
    });
    const newAttempts = winner.attempts.filter((attempt) => !baselineAttempts.has(attempt.id));
    expect(newAttempts.map((a) => [a.returnId, a.kind, a.outcome])).toEqual([
      [returnId, "accept", "failed"],
    ]);
    const added = winner.outbox.filter((entry) => !baselineOutbox.has(entry.id));
    expect(added.map((entry) => [entry.producer, entry.topic, entry.key])).toEqual([
      ["returns", "returns.items.rejected.v1", returnId],
    ]);
    // the accept's first attempt lost its CAS, its fresh retry read the rejection and answered exactly that conflict,
    // and the loser left NOTHING behind
    expect(lost.status).toBe(409);
    expect(lost.body).toEqual({
      code: "BUSINESS_RULE",
      message: "Return is not ready for acceptance",
      retryable: false,
      fields: [],
    });
    expect(controls.txs.size).toBe(3);
    const after = await snapshot(order.tenantId);
    expect(after).toEqual(winner);
    expect(after.stock).toEqual(baseline.stock);
    expect(after.reservations).toEqual(baseline.reservations);
    expect(after.ledger).toEqual(baseline.ledger);
    expect(await returnLedgerOf(order.tenantId)).toEqual([]);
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

    await settle(order, pending, 3);
    const retried = await accept(order, returnId, restockItems(order, [0]));
    expect(retried.status).toBe(200);
    expect(retried.body).toMatchObject({ lines: [{ outcome: "restocked", appliedQuantity: 2 }] });
  });

  it("a legacy dispatched fulfilment whose items carry NO line refs could feed the pool, so it blocks too (unknown identity never excludes)", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }, { quantity: 1, stockOf: 0 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    // production now rejects a ref-less item for a same-product pair, so dispatch a VALID sibling and then patch its
    // stored items to the historical ref-less shape (tenant-scoped), reading the stored shape back before using it
    const legacy = await dispatch(order, [{ line: 1, quantity: 1 }]);
    const productRef = order.lines[1]?.productId ?? "";
    const patched = await prisma.fulfillmentOrder.updateMany({
      where: { id: legacy, tenantId: order.tenantId },
      data: { items: [{ productRef, quantity: 1 }] },
    });
    expect(patched.count).toBe(1);
    const stored = await prisma.fulfillmentOrder.findFirst({
      where: { id: legacy, tenantId: order.tenantId },
    });
    expect(stored?.items).toEqual([{ productRef, quantity: 1 }]);
    expect(stored?.dispatchedAt).not.toBeNull();
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 1 }]);
    const baseline = await snapshot(order.tenantId);

    const refused = await accept(order, returnId, restockItems(order, [0]));

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: "SHIPMENT_STOCK_PENDING",
      details: { fulfilmentIds: [legacy] },
    });
    expect(await snapshot(order.tenantId)).toEqual(baseline);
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

  /** A lettered alias of the canonical order id: a DISTINCT spelling PostgreSQL's uuid type reads as the same order. */
  const aliasOf = (order: SeededOrder): string => order.orderId.toUpperCase(); // seedOrder ids always have a letter

  /** L-A1: aliases are discovered from FULFILMENT rows, so a fulfilment and its deduction move to the alias together. */
  async function moveToAlias(order: SeededOrder, fulfilment: string): Promise<string> {
    const alias = aliasOf(order);
    await prisma.fulfillmentOrder.updateMany({
      where: { id: fulfilment, tenantId: order.tenantId },
      data: { orderRef: alias },
    });
    await prisma.$executeRaw`UPDATE "inventory"."inventory_adjustments" SET "order_ref" = ${alias}
      WHERE "tenant_id" = ${order.tenantId} AND "kind" = 'order_shipment' AND "fulfillment_order_id" = ${fulfilment}::uuid`;
    return alias;
  }

  it("a deduction recorded under another spelling of the order id (the fulfilment AND its ledger row carry the lettered alias) is still the order's deduction, and the new credit is written under the canonical id", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    const fulfilment = await shipped(order, [{ line: 0, quantity: 2 }]);
    const alias = await moveToAlias(order, fulfilment);
    const storedFulfilment = await prisma.fulfillmentOrder.findFirst({
      where: { id: fulfilment, tenantId: order.tenantId },
    });
    const storedLedger = await prisma.inventoryAdjustment.findMany({
      where: { tenantId: order.tenantId, kind: "order_shipment" },
    });
    expect(storedFulfilment?.orderRef).toBe(alias);
    expect(storedLedger.map((row) => row.orderRef)).toEqual([alias]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);

    const response = await accept(order, returnId, restockItems(order, [0]));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ lines: [{ outcome: "restocked", appliedQuantity: 2 }] });
    const credit = await returnLedgerOf(order.tenantId, returnId);
    expect(credit).toHaveLength(1);
    expect(credit[0]?.orderRef).toBe(order.orderId); // canonical, never the alias
  });

  it("an UNSETTLED dispatch recorded under the lettered alias of the order id still blocks (pending is read under every alias)", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }, { quantity: 1, stockOf: 0 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const sibling = await dispatch(order, [{ line: 1, quantity: 1 }]);
    await prisma.fulfillmentOrder.updateMany({
      where: { id: sibling, tenantId: order.tenantId },
      data: { orderRef: aliasOf(order) },
    });
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const baseline = await snapshot(order.tenantId);

    const refused = await accept(order, returnId, restockItems(order, [0]));

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: "SHIPMENT_STOCK_PENDING",
      details: { fulfilmentIds: [sibling] },
    });
    expect(await snapshot(order.tenantId)).toEqual(baseline);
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

  it("two warehouses: the first accept answers 409 RESTOCK_LOCATION_REQUIRED with BOTH candidates (a registered name, and null for a UUID with no registry row), a stale choice is refused again, the real choice restocks THAT row", async () => {
    const { order, a, b } = await twoWarehouseOrder(true);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 1 }]);
    const baseline = await snapshot(order.tenantId);

    const ambiguous = await accept(order, returnId, restockItems(order, [0]));
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.body).toMatchObject({
      code: "RESTOCK_LOCATION_REQUIRED",
      details: {
        lines: [
          {
            orderItemRef: order.lines[0]?.lineId,
            candidates: expect.arrayContaining([
              expect.objectContaining({
                itemId: a?.itemId,
                warehouseId: a?.warehouseId,
                warehouseName: "Cairo (t3b)",
                remaining: 2,
              }),
              expect.objectContaining({
                itemId: b?.itemId,
                warehouseId: b?.warehouseId,
                warehouseName: null,
                remaining: 2,
              }),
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

    const chosen = await accept(order, returnId, restockItems(order, [0], b?.itemId));
    expect(chosen.status).toBe(200);
    expect(chosen.body).toMatchObject({
      lines: [{ outcome: "restocked", appliedQuantity: 1, itemId: b?.itemId }],
    });
    expect(await onHandOf(order, 0, 1)).toBe(5 - 2 + 1);
    expect(await onHandOf(order, 0, 0)).toBe(5 - 2);
  });

  it("a PREVIOUSLY ELIGIBLE choice that went stale (its row is exhausted) is refused with the REFRESHED candidates: no reroute to the other row, nothing written", async () => {
    const { order, a, b } = await twoWarehouseOrder();
    const first = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const second = await inspectedReturn(order, [{ line: 0, quantity: 1 }]);
    const choseA = await accept(order, first, restockItems(order, [0], a?.itemId));
    expect(choseA.status).toBe(200); // A was eligible and is now fully restocked
    const baseline = await snapshot(order.tenantId);

    const stale = await accept(order, second, restockItems(order, [0], a?.itemId));

    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: "RESTOCK_LOCATION_REQUIRED" });
    const candidates = (
      stale.body as {
        details: { lines: { candidates: { itemId: string; remaining: number }[] }[] };
      }
    ).details.lines[0]?.candidates;
    expect(candidates?.map((candidate) => [candidate.itemId, candidate.remaining])).toEqual([
      [b?.itemId, 2],
    ]);
    expect(await snapshot(order.tenantId)).toEqual(baseline);
    expect(await onHandOf(order, 0, 1)).toBe(5 - 2); // B never received the credit
  });

  it("a choice naming ANOTHER tenant's stock row is never honoured: the refusal lists this order's own candidates and neither tenant changes", async () => {
    const { order, a, b } = await twoWarehouseOrder();
    const foreignOrder = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(foreignOrder, [{ line: 0, quantity: 2 }]);
    const foreignItem = foreignOrder.lines[0]?.rows[0]?.itemId ?? "";
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 1 }]);
    const baseline = await snapshot(order.tenantId);
    const foreignBaseline = await snapshot(foreignOrder.tenantId);

    const refused = await accept(order, returnId, restockItems(order, [0], foreignItem));

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: "RESTOCK_LOCATION_REQUIRED" });
    // the refreshed list is EXACTLY this order's two own rows, never an empty or partial one
    const refusedLines = (
      refused.body as {
        details: {
          lines: {
            orderItemRef: string;
            candidates: { itemId: string; warehouseId: string; remaining: number }[];
          }[];
        };
      }
    ).details.lines;
    expect(refusedLines.map((line) => line.orderItemRef)).toEqual([order.lines[0]?.lineId]);
    const byItem = (x: readonly unknown[], y: readonly unknown[]): number =>
      String(x[0]).localeCompare(String(y[0]));
    expect(
      (refusedLines[0]?.candidates ?? [])
        .map((c) => [c.itemId, c.warehouseId, c.remaining])
        .sort(byItem),
    ).toEqual(
      [
        [a?.itemId, a?.warehouseId, 2],
        [b?.itemId, b?.warehouseId, 2],
      ].sort(byItem),
    );
    expect(JSON.stringify(refused.body)).not.toContain(foreignItem);
    expect(await snapshot(order.tenantId)).toEqual(baseline);
    expect(await snapshot(foreignOrder.tenantId)).toEqual(foreignBaseline);
  });

  it("a repeated SKU given in REVERSED order with a deliberately UNDER-deducted pool: the FIRST persisted line gets the units, the second is capped, ONE grouped claim, and the stored and replayed outcomes are exactly the persisted-order answer", async () => {
    const order = await seedOrder(newTenant(), [
      { quantity: 2, rows: [{ onHand: 10, reserve: 5 }] },
      { quantity: 3, stockOf: 0 },
    ]);
    // 3 units were deducted in total although 2 + 3 = 5 were ordered
    await shipped(order, [
      { line: 0, quantity: 2 },
      { line: 1, quantity: 1 },
    ]);
    const returnId = await inspectedReturn(order, [
      { line: 0, quantity: 2 },
      { line: 1, quantity: 3 },
    ]);
    const stockBefore = await onHandOf(order);
    resetControls();

    const response = await accept(order, returnId, restockItems(order, [1, 0]));

    expect(response.status).toBe(200);
    const row = order.lines[0]?.rows[0];
    const expected = [
      {
        orderItemRef: order.lines[0]?.lineId,
        requestedQuantity: 2,
        appliedQuantity: 2,
        outcome: "restocked",
        itemId: row?.itemId,
        warehouseId: row?.warehouseId,
      },
      {
        orderItemRef: order.lines[1]?.lineId,
        requestedQuantity: 3,
        appliedQuantity: 1,
        outcome: "capped",
        itemId: row?.itemId,
        warehouseId: row?.warehouseId,
      },
    ];
    expect((response.body as { lines: unknown[] }).lines).toMatchObject(expected);
    expect(await onHandOf(order)).toBe(stockBefore + 3);
    const ledger = await returnLedgerOf(order.tenantId, returnId);
    expect(ledger).toHaveLength(1); // one physical row, ONE grouped claim of the whole 2 + 1
    expect(ledger[0]?.delta).toBe(3);
    expect(controls.claimed).toEqual([row?.itemId.toLowerCase()]);

    const replay = await accept(order, returnId, restockItems(order, [1, 0]));
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ replay: true });
    expect((replay.body as { lines: unknown[] }).lines).toEqual(
      (response.body as { lines: unknown[] }).lines,
    );
    expect(await onHandOf(order)).toBe(stockBefore + 3);
  });

  it("a reversed MULTI-row decision (descending item input) is persisted in the return's order and WRITTEN in ascending item order", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }, { quantity: 2 }]);
    await shipped(order, [
      { line: 0, quantity: 2 },
      { line: 1, quantity: 2 },
    ]);
    const itemOf = (line: number): string =>
      (order.lines[line]?.rows[0]?.itemId ?? "").toLowerCase();
    // persist the return with the line whose stock row sorts LAST first: descending item input
    const [big, small] = itemOf(0) > itemOf(1) ? [0, 1] : [1, 0];
    const returnId = await inspectedReturn(order, [
      { line: big ?? 0, quantity: 2 },
      { line: small ?? 1, quantity: 2 },
    ]);
    resetControls();

    const response = await accept(order, returnId, restockItems(order, [big ?? 0, small ?? 1]));

    expect(response.status).toBe(200);
    expect(
      (response.body as { lines: { orderItemRef: string }[] }).lines.map(
        (line) => line.orderItemRef,
      ),
    ).toEqual([order.lines[big ?? 0]?.lineId, order.lines[small ?? 1]?.lineId]);
    // the planner groups per item, ascending: the SMALLER item id is claimed (and written) first
    expect(controls.claimed).toEqual([itemOf(small ?? 1), itemOf(big ?? 0)]);
    expect(await returnLedgerOf(order.tenantId, returnId)).toHaveLength(2);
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

  it("a shared physical row whose ledger names CONFLICTING variants is a typed 409 RESTOCK_REVIEW_REQUIRED (mixed_variant_identity): no stock, no ledger, no outbox effect", async () => {
    const order = await seedOrder(newTenant(), [
      { quantity: 1, rows: [{ onHand: 10, reserve: 2 }] },
      { quantity: 1, stockOf: 0 },
    ]);
    await shipped(order, [{ line: 0, quantity: 1 }]);
    const second = await shipped(order, [{ line: 1, quantity: 1 }]);
    const row = order.lines[0]?.rows[0];
    // the legacy shape: ONE variant-less physical row with a second shipment attributed to ANOTHER variant
    const otherVariant = crypto.randomUUID();
    await prisma.inventoryItem.updateMany({
      where: { id: row?.itemId ?? "", tenantId: order.tenantId },
      data: { variantRef: null },
    });
    await prisma.inventoryAdjustment.updateMany({
      where: { tenantId: order.tenantId, fulfillmentOrderId: second, kind: "order_shipment" },
      data: { variantRef: otherVariant },
    });
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 1 }]);
    const baseline = await snapshot(order.tenantId);

    const refused = await accept(order, returnId, restockItems(order, [0]));

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: "RESTOCK_REVIEW_REQUIRED",
      details: {
        lines: [{ orderItemRef: order.lines[0]?.lineId, reason: "mixed_variant_identity" }],
      },
    });
    expect(await snapshot(order.tenantId)).toEqual(baseline);
  });

  it("a LEGACY text stock location Returns cannot represent: the list shows the line as REVIEW (no candidates) and the accept is a typed 409 RETURN_REVIEW_REQUIRED BEFORE any write — never a 500", async () => {
    const order = await seedOrder(newTenant(), [
      { quantity: 2, rows: [{ onHand: 10, reserve: 2, legacy: true }] },
    ]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    expect(order.lines[0]?.rows[0]?.warehouseId.startsWith("wh-legacy-")).toBe(true);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const baseline = await snapshot(order.tenantId);

    const preview = await previewOf(order, returnId);
    expect(preview).not.toEqual({ unavailable: true });
    expect(
      isValidAcceptPreview(preview, [{ orderItemRef: order.lines[0]?.lineId ?? "", quantity: 2 }]),
    ).toBe(true);
    expect(preview).toMatchObject({
      lines: [{ poolState: "review", candidates: [], shipmentPending: false }],
    });

    const refused = await accept(order, returnId, restockItems(order, [0]));

    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      code: "RETURN_REVIEW_REQUIRED",
      details: {
        reasons: [
          {
            code: "UNREPRESENTABLE_LOCATION",
            reason: "unrepresentable_location",
            orderItemRef: order.lines[0]?.lineId,
          },
        ],
      },
    });
    expect(await snapshot(order.tenantId)).toEqual(baseline);
  });

  it("a manual stock change landing between the restock's read and its write loses the CAS, the attempt is retried on a FRESH transaction and both movements survive", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const stockBefore = await onHandOf(order);
    const line = order.lines[0];
    let interference = 0;
    resetControls({
      hooks: () => ({
        "inventoryItem.updateMany": {
          before: async () => {
            if (interference > 0) return;
            interference += 1;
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
      }),
    });

    const response = await accept(order, returnId, restockItems(order, [0]));

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ lines: [{ outcome: "restocked", appliedQuantity: 2 }] });
    expect(interference).toBe(1); // the manual change really landed in the window
    expect(controls.txs.size).toBe(2); // the lost CAS and exactly ONE fresh retry
    expect(await onHandOf(order)).toBe(stockBefore + 4 + 2);
    expect(await returnLedgerOf(order.tenantId, returnId)).toHaveLength(1);
  });

  describe("every failure after a write rolls EVERYTHING back (versions, status, decision, attempts, both outboxes, levels, reservations, claims)", () => {
    interface Failure {
      readonly name: string;
      readonly arm: () => void;
      /** The distinguishable error the accept must reject with. */
      readonly rejection: { readonly stage: string } | RegExp;
      /** Sentinel stage whose hit count must be exactly one (none for a lost claim). */
      readonly stage: string | null;
    }
    const FIRST_UPDATE = "after the FIRST inventory updateMany";
    const FIRST_SAVE = "after the FIRST items.save resolved";
    const SECOND_CLAIM = "after the SECOND REAL ledger claim";
    const FINAL_CAS = "after the final RETURN CAS write";
    const INVENTORY_OUTBOX = "after the INVENTORY outbox append";
    const RETURNS_OUTBOX = "after the RETURNS outbox append";
    const outboxFailure = (producer: string, stage: string) => (): void =>
      resetControls({
        hooks: () => ({
          "outboxEntry.createMany": {
            after: (args) => {
              const data = (args[0] as { data: { producer?: string | null }[] }).data;
              if (data.some((row) => row.producer === producer)) throw sentinel(stage);
            },
          },
        }),
      });
    const failures: readonly Failure[] = [
      {
        name: "after the FIRST inventory updateMany (before the reservation replacement and the outbox)",
        arm: () =>
          resetControls({
            hooks: () => {
              let writes = 0; // per attempt
              return {
                "inventoryItem.updateMany": {
                  after: () => {
                    writes += 1;
                    if (writes === 1) throw sentinel(FIRST_UPDATE);
                  },
                },
              };
            },
          }),
        rejection: { stage: FIRST_UPDATE },
        stage: FIRST_UPDATE,
      },
      {
        name: "after the FIRST items.save RESOLVED (the whole first row, outbox included, is written)",
        arm: () => resetControls({ failAfterSaveAt: 1 }),
        rejection: { stage: FIRST_SAVE },
        stage: FIRST_SAVE,
      },
      {
        name: "at the SECOND ledger claim answering LOST (L-A5: it throws, it is never an already-restocked replay)",
        arm: () => resetControls({ loseClaimAt: 2 }),
        rejection: /order_return claim lost for \(return/,
        stage: null,
      },
      {
        name: "after the SECOND REAL ledger claim inserted its row",
        arm: () => resetControls({ failAfterClaimAt: 2 }),
        rejection: { stage: SECOND_CLAIM },
        stage: SECOND_CLAIM,
      },
      {
        name: "after the final RETURN CAS write",
        arm: () =>
          resetControls({
            hooks: () => ({
              "returnRequest.updateMany": {
                after: () => {
                  throw sentinel(FINAL_CAS);
                },
              },
            }),
          }),
        rejection: { stage: FINAL_CAS },
        stage: FINAL_CAS,
      },
      {
        name: "after the INVENTORY outbox append",
        arm: outboxFailure("inventory", INVENTORY_OUTBOX),
        rejection: { stage: INVENTORY_OUTBOX },
        stage: INVENTORY_OUTBOX,
      },
      {
        name: "after the RETURNS outbox append",
        arm: outboxFailure("returns", RETURNS_OUTBOX),
        rejection: { stage: RETURNS_OUTBOX },
        stage: RETURNS_OUTBOX,
      },
    ];

    it.each(failures)(
      "$name: the call rejects with ITS OWN error, nothing is left behind, and the same call then succeeds",
      async ({ arm, rejection, stage }) => {
        // two lines of two products: two stock rows are written, so a failure after the first leaves a half-write to
        // undo; a FOREIGN reservation survives every shipment and must survive the failure and the success alike
        const order = await seedOrder(newTenant(), [
          { quantity: 2, rows: [{ onHand: 10, reserve: 2, foreignReserve: 1 }] },
          { quantity: 2, rows: [{ onHand: 10, reserve: 2, foreignReserve: 1 }] },
        ]);
        await shipped(order, [
          { line: 0, quantity: 2 },
          { line: 1, quantity: 2 },
        ]);
        const returnId = await inspectedReturn(order, [
          { line: 0, quantity: 2 },
          { line: 1, quantity: 2 },
        ]);
        const baseline = await snapshot(order.tenantId);
        // a NON-EMPTY baseline: surviving reservations and reserved units on both affected rows
        expect(baseline.reservations.filter((r) => r.reference !== order.orderId)).toHaveLength(2);
        expect(baseline.stock.map((item) => item.reserved)).toEqual([1, 1]);
        expect(baseline.stock.map((item) => item.onHand)).toEqual([8, 8]);
        arm(); // resets the counters: nothing of the preparation is counted

        const failed = accept(order, returnId, restockItems(order, [0, 1]));
        if (rejection instanceof RegExp) {
          await expect(failed).rejects.toThrow(rejection);
          expect(controls.hits).toEqual({});
        } else {
          await expect(failed).rejects.toBeInstanceOf(Sentinel);
          await expect(failed).rejects.toMatchObject(rejection);
        }

        if (stage !== null) expect(controls.hits).toEqual({ [stage]: 1 });
        expect(controls.txs.size).toBe(1); // one attempt: a plain failure is never retried
        expect(await snapshot(order.tenantId)).toEqual(baseline);
        expect(paymentsCalls).toEqual([]);

        resetControls();
        const retried = await accept(order, returnId, restockItems(order, [0, 1]));
        expect(retried.status).toBe(200);
        expect(retried.body).toMatchObject({ replay: false });
        expect(await returnLedgerOf(order.tenantId, returnId)).toHaveLength(2);
        const after = await snapshot(order.tenantId);
        // the surviving reservations keep every persisted business field. NOT `createdAt`: a successful save deletes
        // and re-inserts an item's reservation set, which stamps it anew (a rollback, above, restores the full rows)
        const persisted = (rows: typeof baseline.reservations) =>
          rows.map(({ id, tenantId, itemId, quantity, reference }) => ({
            id,
            tenantId,
            itemId,
            quantity,
            reference,
          }));
        expect(persisted(after.reservations)).toEqual(persisted(baseline.reservations));
        expect(after.stock.map((item) => item.reserved)).toEqual([1, 1]);
        expect(after.stock.map((item) => item.onHand)).toEqual([10, 10]);
      },
    );
  });

  it("a retryable failure on every attempt is tried on exactly five FRESH transactions, then propagates; nothing persisted, Payments never called", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const baseline = await snapshot(order.tenantId);
    resetControls({
      hooks: () => ({
        "returnRequest.updateMany": {
          after: () => {
            throw new ConcurrencyError("injected optimistic-lock failure");
          },
        },
      }),
    });

    await expect(accept(order, returnId, restockItems(order, [0]))).rejects.toBeInstanceOf(
      ConcurrencyError,
    );

    expect(controls.attempts).toBe(5);
    expect(controls.txs.size).toBe(5); // five DISTINCT underlying transactions, none reused
    expect(await snapshot(order.tenantId)).toEqual(baseline);
    expect(paymentsCalls).toEqual([]);
  });

  it("a NON-retryable failure propagates on the first attempt: exactly one transaction, nothing persisted, Payments never called", async () => {
    const order = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(order, [{ line: 0, quantity: 2 }]);
    const returnId = await inspectedReturn(order, [{ line: 0, quantity: 2 }]);
    const baseline = await snapshot(order.tenantId);
    resetControls({
      hooks: () => ({
        "returnRequest.updateMany": {
          after: () => {
            throw new Error("injected non-retryable failure");
          },
        },
      }),
    });

    await expect(accept(order, returnId, restockItems(order, [0]))).rejects.toThrow(
      "injected non-retryable failure",
    );

    expect(controls.attempts).toBe(1);
    expect(controls.txs.size).toBe(1);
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

  // ------------------------------------------------------------------------ the shipped preview (manual overlap, SQL)

  it("the SHIPPED preview reads the manual return_restock overlap from the real ledger under RLS: exact quantity over rows at/after the earliest anchor only (the earliest across ALIASES), never system order_return rows, other tenants, products, variants, reasons or negative deltas", async () => {
    const order = await seedOrder(newTenant(), [
      { quantity: 3, rows: [{ onHand: 10, reserve: 0 }] },
    ]);
    // TWO settled shipments of the one stock row; the EARLIER one is then recorded under the lettered alias
    await reserveRow(order, 0, 0, 1);
    const earlier = await shipped(order, [{ line: 0, quantity: 1 }]);
    await reserveRow(order, 0, 0, 2);
    const later = await shipped(order, [{ line: 0, quantity: 2 }]);
    const alias = await moveToAlias(order, earlier);
    const anchor = new Date("2026-01-10T00:00:00.000Z");
    const laterAt = new Date("2026-01-11T00:00:00.000Z");
    for (const [fulfillmentOrderId, createdAt] of [
      [earlier, anchor],
      [later, laterAt],
    ] as const) {
      await prisma.inventoryAdjustment.updateMany({
        where: { tenantId: order.tenantId, kind: "order_shipment", fulfillmentOrderId },
        data: { createdAt },
      });
    }
    const shipmentRows = await prisma.inventoryAdjustment.findMany({
      where: { tenantId: order.tenantId, kind: "order_shipment" },
      orderBy: { createdAt: "asc" },
    });
    expect(
      shipmentRows.map((r) => [r.fulfillmentOrderId, r.orderRef, r.createdAt, r.delta]),
    ).toEqual([
      [earlier, alias, anchor, -1],
      [later, order.orderId, laterAt, -2],
    ]);
    const storedFulfilments = await prisma.fulfillmentOrder.findMany({
      where: { tenantId: order.tenantId },
    });
    expect(new Map(storedFulfilments.map((f) => [f.id, f.orderRef]))).toEqual(
      new Map([
        [earlier, alias],
        [later, order.orderId],
      ]),
    );
    const line = order.lines[0];
    const row = line?.rows[0];
    const at = (offsetMs: number): Date => new Date(anchor.getTime() + offsetMs);
    const manual = (over: {
      readonly kind: "receive" | "adjust";
      readonly delta: number;
      readonly createdAt: Date;
      readonly reason?: string;
      readonly tenantId?: string;
      readonly productRef?: string;
      readonly variantRef?: string;
    }) =>
      prisma.inventoryAdjustment.create({
        data: {
          id: crypto.randomUUID(),
          tenantId: over.tenantId ?? order.tenantId,
          itemId: row?.itemId ?? "",
          productRef: over.productRef ?? line?.productId ?? "",
          variantRef: over.variantRef ?? line?.variantId ?? null,
          warehouseId: row?.warehouseId ?? "",
          kind: over.kind,
          reason: over.reason ?? "return_restock",
          delta: over.delta,
          onHandAfter: 50,
          reservedAfter: 0,
          actorId: "staff-itest",
          createdAt: over.createdAt,
        },
      });
    const otherTenant = newTenant();
    tracked.tenants.add(otherTenant);
    await manual({ kind: "receive", delta: 2, createdAt: at(0) }); // AT the anchor: counts
    await manual({ kind: "adjust", delta: 3, createdAt: at(5_000) }); // after, an adjust: counts
    await manual({ kind: "receive", delta: 5, createdAt: at(9_000) }); // an unrelated manual addition (no order link): counts
    await manual({ kind: "receive", delta: 100, createdAt: at(-1) }); // BEFORE the anchor: excluded
    await manual({ kind: "adjust", delta: -4, createdAt: at(6_000) }); // negative: excluded
    await manual({ kind: "receive", delta: 50, createdAt: at(6_000), reason: "received" }); // wrong reason
    await manual({
      kind: "receive",
      delta: 60,
      createdAt: at(6_000),
      variantRef: crypto.randomUUID(),
    }); // wrong variant
    await manual({
      kind: "receive",
      delta: 70,
      createdAt: at(6_000),
      productRef: crypto.randomUUID(),
    }); // wrong product
    await manual({ kind: "receive", delta: 80, createdAt: at(6_000), tenantId: otherTenant }); // wrong tenant
    const [first, second] = [
      await inspectedReturn(order, [{ line: 0, quantity: 1 }]),
      await inspectedReturn(order, [{ line: 0, quantity: 2 }]),
    ];
    // a SYSTEM order_return row of the same variant (reason return_restock too) lands after the anchor: excluded
    const credited = await accept(order, first, restockItems(order, [0]));
    expect(credited.status).toBe(200);
    expect(await returnLedgerOf(order.tenantId, first)).toHaveLength(1);

    const preview = await previewOf(order, second);

    expect(preview).not.toEqual({ unavailable: true });
    expect(isValidAcceptPreview(preview, [{ orderItemRef: line?.lineId ?? "", quantity: 2 }])).toBe(
      true,
    );
    expect(preview).toMatchObject({
      lines: [
        {
          poolState: "eligible",
          candidates: [{ itemId: row?.itemId, warehouseId: row?.warehouseId, remaining: 2 }],
          manualReturnRestock: {
            state: "known",
            quantity: 2 + 3 + 5,
            scope: "variant_since_first_shipment",
          },
        },
      ],
    });
  });

  it("the shipped preview's manual advisory is a KNOWN zero when nothing was added by hand, and UNAVAILABLE (never zero) when the order never shipped", async () => {
    const shippedOrder = await seedOrder(newTenant(), [{ quantity: 2 }]);
    await shipped(shippedOrder, [{ line: 0, quantity: 2 }]);
    const shippedReturn = await inspectedReturn(shippedOrder, [{ line: 0, quantity: 2 }]);
    const unshippedOrder = await seedOrder(newTenant(), [{ quantity: 2 }]);
    const unshippedReturn = await inspectedReturn(unshippedOrder, [{ line: 0, quantity: 2 }]);

    const known = await previewOf(shippedOrder, shippedReturn);
    const unanchored = await previewOf(unshippedOrder, unshippedReturn);

    expect(known).toMatchObject({
      lines: [
        {
          poolState: "eligible",
          manualReturnRestock: {
            state: "known",
            quantity: 0,
            scope: "variant_since_first_shipment",
          },
        },
      ],
    });
    expect(unanchored).toMatchObject({
      lines: [{ poolState: "absent", manualReturnRestock: { state: "unavailable" } }],
    });
    expect(
      isValidAcceptPreview(unanchored, [
        { orderItemRef: unshippedOrder.lines[0]?.lineId ?? "", quantity: 2 },
      ]),
    ).toBe(true);
  });
});
