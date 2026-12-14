import type { TransactionalUnitOfWork } from "@platform/repository";
import { ConcurrencyError } from "@platform/utils";
import type { FulfillmentTransitioned } from "../domain/events/fulfillment-transitioned.event";
import type { FulfillmentOrder } from "../domain/fulfillment-order";
import type { FulfillmentOrderRepository } from "../domain/fulfillment-order-repository";
import {
  FulfillmentOrderMapper,
  type FulfillmentOrderRow,
} from "../infrastructure/fulfillment-order.mapper";
import type { OrderLockState, OrderStockGatePort } from "../application/ports";

/** One entry of the call trace shared by the recording gate and the store. */
export type TraceEntry = string;

/** `toRow`'s carrierReference literal is wider than the row type; the shapes are identical at runtime. */
function rowOf(order: FulfillmentOrder, tenantId: string, version: number): FulfillmentOrderRow {
  return { ...FulfillmentOrderMapper.toRow(order, tenantId), version } as FulfillmentOrderRow;
}

interface StoredRow {
  readonly tenantId: string;
  readonly row: FulfillmentOrderRow;
}

/**
 * A `FulfillmentOrderRepository` that persists through the REAL mapper (so what is reloaded is what a
 * Postgres row would hold — `dispatchedAt` included), versions rows like `PrismaFulfillmentOrderRepository`
 * (CAS on `version`), keeps an outbox list, and records reads/saves in a shared trace. Its journal
 * (`snapshot`/`restore`) lets {@link JournalledUnitOfWork} roll a failed attempt back.
 */
export class MapperBackedFulfillmentOrders implements FulfillmentOrderRepository {
  private rows = new Map<string, StoredRow>();
  /** `<fulfilmentId>:<toStatus>` per persisted event, in order. */
  outbox: string[] = [];
  /** When set, the next save throws AFTER writing the row and the outbox (a failure inside the tx). */
  failNextSaveAfterWrite: Error | null = null;
  /** When set, the next `n` saves throw this error before writing anything. */
  failSaves: { remaining: number; error: Error } | null = null;

  constructor(private readonly trace: TraceEntry[] = []) {}

  seed(order: FulfillmentOrder, tenantId: string): void {
    this.rows.set(`${tenantId}:${order.id.toString()}`, {
      tenantId,
      row: rowOf(order, tenantId, order.version + 1),
    });
  }

  save(order: FulfillmentOrder, tenantId: string): Promise<void> {
    this.trace.push("save");
    if (this.failSaves !== null && this.failSaves.remaining > 0) {
      this.failSaves.remaining -= 1;
      return Promise.reject(this.failSaves.error);
    }
    const key = `${tenantId}:${order.id.toString()}`;
    const existing = this.rows.get(key);
    if (existing !== undefined && existing.row.version !== order.version) {
      return Promise.reject(
        new ConcurrencyError(`FulfillmentOrder ${order.id.toString()} was modified concurrently`),
      );
    }
    const version = existing === undefined ? 1 : existing.row.version + 1;
    this.rows.set(key, {
      tenantId,
      row: rowOf(order, tenantId, version),
    });
    for (const event of order.pullDomainEvents()) {
      const transitioned = event as FulfillmentTransitioned;
      this.outbox.push(`${order.id.toString()}:${transitioned.data.toStatus}`);
    }
    if (this.failNextSaveAfterWrite !== null) {
      const error = this.failNextSaveAfterWrite;
      this.failNextSaveAfterWrite = null;
      return Promise.reject(error);
    }
    return Promise.resolve();
  }

  findById(id: string, tenantId: string): Promise<FulfillmentOrder | null> {
    this.trace.push("read");
    const stored = this.rows.get(`${tenantId}:${id}`);
    return Promise.resolve(
      stored === undefined ? null : FulfillmentOrderMapper.toDomain(stored.row),
    );
  }

  findByOrderRef(orderRef: string, tenantId: string): Promise<FulfillmentOrder | null> {
    const all = this.all(orderRef, tenantId);
    return Promise.resolve(all.at(-1) ?? null);
  }

  findAllByOrderRef(orderRef: string, tenantId: string): Promise<readonly FulfillmentOrder[]> {
    return Promise.resolve(this.all(orderRef, tenantId));
  }

  findByOrderRefs(
    orderRefs: readonly string[],
    tenantId: string,
  ): Promise<ReadonlyMap<string, FulfillmentOrder>> {
    const found = new Map<string, FulfillmentOrder>();
    for (const ref of orderRefs) {
      const latest = this.all(ref, tenantId).at(-1);
      if (latest !== undefined) found.set(ref, latest);
    }
    return Promise.resolve(found);
  }

  findAllByOrderRefs(
    orderRefs: readonly string[],
    tenantId: string,
  ): Promise<ReadonlyMap<string, readonly FulfillmentOrder[]>> {
    const grouped = new Map<string, readonly FulfillmentOrder[]>();
    for (const ref of new Set(orderRefs)) {
      const all = this.all(ref, tenantId);
      if (all.length > 0) grouped.set(ref, all);
    }
    return Promise.resolve(grouped);
  }

  /** What is stored right now, reloaded through the mapper (a fresh aggregate each call). */
  reload(id: string, tenantId: string): FulfillmentOrder | null {
    const stored = this.rows.get(`${tenantId}:${id}`);
    return stored === undefined ? null : FulfillmentOrderMapper.toDomain(stored.row);
  }

  snapshot(): { rows: Map<string, StoredRow>; outbox: string[] } {
    return { rows: new Map(this.rows), outbox: [...this.outbox] };
  }

  restore(snapshot: { rows: Map<string, StoredRow>; outbox: string[] }): void {
    this.rows = new Map(snapshot.rows);
    this.outbox = [...snapshot.outbox];
  }

  private all(orderRef: string, tenantId: string): FulfillmentOrder[] {
    return [...this.rows.values()]
      .filter((stored) => stored.tenantId === tenantId && stored.row.orderRef === orderRef)
      .map((stored) => FulfillmentOrderMapper.toDomain(stored.row));
  }
}

/** Runs the work and rolls the store back when it throws — what a database transaction does. */
export class JournalledUnitOfWork implements TransactionalUnitOfWork<unknown> {
  attempts = 0;
  constructor(
    private readonly store: MapperBackedFulfillmentOrders,
    private readonly trace: TraceEntry[] = [],
  ) {}

  async run<T>(work: (context: unknown) => Promise<T>): Promise<T> {
    this.attempts += 1;
    this.trace.push("tx:begin");
    const snapshot = this.store.snapshot();
    try {
      const result = await work({ tx: this.attempts });
      this.trace.push("tx:commit");
      return result;
    } catch (error) {
      this.store.restore(snapshot);
      this.trace.push("tx:rollback");
      throw error;
    }
  }
}

/** An {@link OrderStockGatePort} that records into the shared trace and can be scripted to fail. */
export class RecordingOrderStockGate implements OrderStockGatePort {
  readonly closedOrders = new Set<string>();
  readonly missingOrders = new Set<string>();
  /** Errors thrown by successive `lock` calls (`null` = succeed). Consumed in order. */
  lockFailures: (Error | null)[] = [];
  lockCalls: { orderRef: string; tenantId: string }[] = [];

  constructor(private readonly trace: TraceEntry[] = []) {}

  scope(): Promise<void> {
    this.trace.push("scope");
    return Promise.resolve();
  }

  lock(orderRef: string, tenantId: string): Promise<OrderLockState> {
    this.trace.push("lock");
    this.lockCalls.push({ orderRef, tenantId });
    const failure = this.lockFailures.shift();
    if (failure !== undefined && failure !== null) return Promise.reject(failure);
    return Promise.resolve({
      exists: !this.missingOrders.has(orderRef),
      open: !this.closedOrders.has(orderRef),
    });
  }
}
