import type {
  CommitFulfillmentStock,
  CommitFulfillmentStockInput,
  CommitFulfillmentStockResult,
  OrderLineIdentity,
  ReleaseOrderReservations,
  TenantUnitOfWork,
} from "@platform/inventory";
import { isRetryableTransactionError } from "@platform/inventory";
import type { FulfillmentOrder, FulfillmentOrderRepository } from "@platform/fulfillment";
import type { Order, OrderRepository } from "@platform/orders";
import { type Logger, logger as defaultLogger } from "@platform/utils";

/**
 * Wave 3b-1b (S4): the ONE coordinator that turns a dispatched fulfilment's reserved stock into shipped stock and
 * gives back whatever an order still holds when it is cancelled. Used by the synchronous cancellation adapter
 * today and by the worker's consumers/reconciler (T3) tomorrow, so the rules live in exactly one place.
 *
 * It NEVER opens a transaction and has no sync/async split: every method takes the caller's open, tenant-scoped
 * `tx`. Everything it does — the Orders row lock, every read, the stock commits, the release — happens in that one
 * transaction, so any thrown error (a refused commit/release Result is thrown here) rolls ALL of it back and the
 * caller's marker with it. Nothing is ever half-released.
 */

/** Why a dispatch commit did nothing (the caller acknowledges and logs; nothing was written). */
export type DispatchCommitOutcome =
  | {
      readonly skipped:
        "fulfilment_not_found" | "order_mismatch" | "order_not_found" | "pre_cutover";
    }
  | { readonly result: CommitFulfillmentStockResult };

export type CleanupOutcome =
  | { readonly skipped: "order_not_found" }
  | {
      readonly commits: readonly CommitFulfillmentStockResult[];
      readonly released: number;
      readonly units: number;
    };

/** What the Orders row says once it is locked (`lockOrderForStock`'s answer). */
export interface LockedOrderState {
  readonly exists: boolean;
  readonly open: boolean;
}

export interface OrderStockCleanupDeps {
  readonly fulfilments: Pick<FulfillmentOrderRepository, "findById" | "findAllByOrderRef">;
  readonly orders: Pick<OrderRepository, "findById">;
  readonly ledger: {
    findOrderShipments(
      fulfillmentOrderId: string,
      tenantId: string,
      tx: unknown,
    ): Promise<readonly unknown[]>;
  };
  readonly commit: Pick<CommitFulfillmentStock, "executeIn">;
  readonly release: Pick<ReleaseOrderReservations, "executeIn">;
  /** FIRST statement of every method. Production: `lockOrderForStock`; injected so tests can record its position. */
  readonly lockOrder: (tx: unknown, tenantId: string, orderId: string) => Promise<LockedOrderState>;
  readonly logger?: Logger;
}

const NEVER = new Date(0);

/** The source-entry-unique, stable line identity (Sol 3 #5): repeated order lines still get distinct refs. */
function lineRefOf(index: number, orderItemRef: string | undefined): string {
  return `line:${index}:${orderItemRef ?? "legacy"}`;
}

export class OrderStockCleanup {
  private readonly deps: OrderStockCleanupDeps;
  private readonly logger: Logger;

  constructor(deps: OrderStockCleanupDeps) {
    this.deps = deps;
    this.logger = deps.logger ?? defaultLogger;
  }

  /**
   * Commit one dispatched fulfilment's reserved stock. Peek (tenant-scoped, no lock) → lock the Orders row → RE-READ
   * under the lock → eligibility gates → commit. `expectedOrderRef` is supplied by the live consumer from its event
   * payload (a mismatch with the persisted fulfilment acks without mutation); the reconciler omits it.
   */
  async commitDispatchedById(
    tenantId: string,
    fulfillmentOrderId: string,
    tx: unknown,
    expectedOrderRef?: string,
  ): Promise<DispatchCommitOutcome> {
    const peek = await this.deps.fulfilments.findById(fulfillmentOrderId, tenantId, tx);
    if (peek === null) return { skipped: "fulfilment_not_found" };
    if (expectedOrderRef !== undefined && peek.orderRef !== expectedOrderRef) {
      return { skipped: "order_mismatch" };
    }
    const orderRef = peek.orderRef;
    const lock = await this.deps.lockOrder(tx, tenantId, orderRef);
    if (!lock.exists) return { skipped: "order_not_found" };
    // The lock serialises us with a cancellation: what we read now is what we commit against.
    const fulfilment = await this.deps.fulfilments.findById(fulfillmentOrderId, tenantId, tx);
    if (fulfilment === null) return { skipped: "fulfilment_not_found" };
    if (fulfilment.dispatchedAt === undefined) return { skipped: "pre_cutover" };
    const order = await this.deps.orders.findById(orderRef, tenantId, tx);
    if (order === null) return { skipped: "order_not_found" };
    const result = await this.commitOne(tenantId, fulfilment, order, tx, !lock.open);
    return { result };
  }

  /**
   * The cancellation cleanup: lock the order, read its lines and EVERY fulfilment, commit what physically shipped
   * (marked `dispatchedAt` or ledger-proven; an unmarked, ledger-less historical fulfilment is never eligible),
   * then release the remainder — one transaction, any error throws.
   */
  async cleanupOrder(tenantId: string, orderId: string, tx: unknown): Promise<CleanupOutcome> {
    const lock = await this.deps.lockOrder(tx, tenantId, orderId);
    if (!lock.exists) return { skipped: "order_not_found" };
    const order = await this.deps.orders.findById(orderId, tenantId, tx);
    if (order === null) return { skipped: "order_not_found" };

    const all = await this.deps.fulfilments.findAllByOrderRef(orderId, tenantId, tx);
    const eligible: FulfillmentOrder[] = [];
    for (const fulfilment of all) {
      if (fulfilment.dispatchedAt !== undefined) {
        eligible.push(fulfilment);
        continue;
      }
      const rows = await this.deps.ledger.findOrderShipments(
        fulfilment.id.toString(),
        tenantId,
        tx,
      );
      if (rows.length > 0) eligible.push(fulfilment);
    }
    eligible.sort(
      (a, b) =>
        (a.dispatchedAt ?? NEVER).getTime() - (b.dispatchedAt ?? NEVER).getTime() ||
        (a.id.toString() < b.id.toString() ? -1 : a.id.toString() > b.id.toString() ? 1 : 0),
    );

    const commits: CommitFulfillmentStockResult[] = [];
    for (const fulfilment of eligible) {
      if (fulfilment.items.length === 0) continue;
      // Sequential on purpose: each commit re-reads its stock rows, so versions are fresh between fulfilments.
      commits.push(await this.commitOne(tenantId, fulfilment, order, tx, true));
    }

    const released = await this.deps.release.executeIn(
      {
        tenantId,
        orderRef: orderId,
        productIds: [...new Set(order.items.map((line) => line.snapshot.productId))],
      },
      tx,
    );
    if (!released.ok) throw released.error;
    return { commits, released: released.value.released, units: released.value.units };
  }

  private async commitOne(
    tenantId: string,
    fulfilment: FulfillmentOrder,
    order: Order,
    tx: unknown,
    orderWasClosed: boolean,
  ): Promise<CommitFulfillmentStockResult> {
    const identities: OrderLineIdentity[] = order.items.map((line) => ({
      productId: line.snapshot.productId,
      variantId: line.snapshot.variantRef ?? null,
    }));
    // The line's own immutable snapshot is the fallback when the persisted item carries no variant: an item that
    // names its order line (`orderItemRef`) is resolved EXACTLY, even where the product has several variants and
    // the product-only resolver would refuse. A ref-less / variant-less line stays on that conservative path.
    const lineById = new Map(order.items.map((line) => [line.id.toString(), line.snapshot]));
    const variantOf = (item: FulfillmentOrder["items"][number]): string | undefined => {
      if (item.variantRef !== undefined) return item.variantRef;
      if (item.orderItemRef === undefined) return undefined;
      const snapshot = lineById.get(item.orderItemRef);
      if (snapshot === undefined || snapshot.productId !== item.productRef.value) return undefined;
      return snapshot.variantRef ?? undefined;
    };
    const input: CommitFulfillmentStockInput = {
      tenantId,
      fulfillmentOrderId: fulfilment.id.toString(),
      orderRef: fulfilment.orderRef,
      lines: fulfilment.items.map((item, index) => {
        const variantId = variantOf(item);
        return {
          lineRef: lineRefOf(index, item.orderItemRef),
          productId: item.productRef.value,
          ...(variantId === undefined ? {} : { variantId }),
          quantity: item.quantity,
        };
      }),
      orderLineIdentities: identities,
    };
    const committed = await this.deps.commit.executeIn(input, tx);
    // A refused Result (only ever an input validation failure) is thrown, never returned as an outcome.
    if (!committed.ok) throw committed.error;
    this.report(committed.value, orderWasClosed);
    return committed.value;
  }

  /** Ids and quantities only — never customer data. `already_committed` is silent. */
  private report(result: CommitFulfillmentStockResult, orderWasClosed: boolean): void {
    for (const line of result.outcomes) {
      const context = {
        orderId: result.orderRef,
        fulfillmentOrderId: result.fulfillmentOrderId,
        lineRef: line.lineRef,
        productId: line.productId,
        requested: line.requested,
        committed: line.committed,
      };
      if (line.reason === "ambiguous_variant") {
        this.logger.warn("inventory.shipment_commit.ambiguous_variant", context);
      } else if (line.reason === "shortfall") {
        this.logger.warn("inventory.shipment_commit.shortfall", context);
      } else if (line.reason === "not_reserved") {
        if (orderWasClosed) this.logger.warn("inventory.shipment_commit.not_reserved", context);
        else this.logger.info("inventory.shipment_commit.not_reserved", context);
      }
    }
  }
}

/** What the synchronous cancellation adapter needs: run the cleanup of one order in its own transaction. */
export interface StockCleanupRunner {
  run(tenantId: string, orderId: string): Promise<CleanupOutcome>;
}

export interface StockCleanupRunnerDeps {
  readonly tenantUnitOfWork: TenantUnitOfWork;
  readonly cleanup: Pick<OrderStockCleanup, "cleanupOrder">;
  /** Whole-transaction attempts (default 3): a conflict, lock timeout or deadlock is repeated on a FRESH transaction. */
  readonly maxAttempts?: number;
}

/**
 * Opens one tenant-scoped transaction per attempt and runs the cleanup in it. A failed attempt is already rolled
 * back, so a retry never sees a partial effect; a non-retryable error, or the last attempt's, escapes.
 */
export function createStockCleanupRunner(deps: StockCleanupRunnerDeps): StockCleanupRunner {
  const maxAttempts = deps.maxAttempts ?? 3;
  return {
    async run(tenantId, orderId) {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await deps.tenantUnitOfWork.run(tenantId, (tx) =>
            deps.cleanup.cleanupOrder(tenantId, orderId, tx),
          );
        } catch (error) {
          if (attempt >= maxAttempts || !isRetryableTransactionError(error)) throw error;
        }
      }
    },
  };
}
