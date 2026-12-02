import type { EventContext, OutboxWriter } from "@platform/messaging";
import { buildPaginatedPage, normalizePageSize } from "@platform/repository";
import type { CursorPage, Paginated } from "@platform/types";
import { InventoryItem } from "../domain/inventory-item";
import type { InventoryItemRepository } from "../domain/inventory-item-repository";
import { resolveStockRow } from "../domain/resolve-stock-row";
import type {
  StockLevelQuery,
  StockLevelReader,
  StockLevelRecord,
} from "../domain/stock-level-reader";
import { journalWrite } from "./in-memory-tenant-unit-of-work";

export interface InMemoryInventoryItemRepositoryDeps {
  readonly outbox: OutboxWriter;
  readonly context: EventContext;
}

/**
 * A detached copy of a stored aggregate. Only the persisted state is carried (no pending domain events — those
 * are written to the outbox by `save`), through the same `reconstitute` seam the Prisma mapper uses.
 */
function cloneItem(item: InventoryItem): InventoryItem {
  return InventoryItem.reconstitute(
    item.id,
    item.product,
    item.warehouseId,
    item.stockLevel,
    item.reservations,
    item.version,
    item.variantRef,
  );
}

/**
 * In-memory `InventoryItemRepository`. Persists the aggregate and writes its events to the outbox
 * on save. The natural-key lookup scans the store (acceptable for the in-memory adapter).
 * ADR-0014 (WP-10, T10.3): keyed by `(tenantId, itemId)`.
 *
 * Wave 3a-2 (C5): clone-on-read AND clone-on-save. The store never hands out (or keeps) a live aggregate, so a use
 * case that throws after mutating a loaded item leaves the store untouched, exactly like a rolled-back database
 * transaction. A save made through an `InMemoryTransaction` (`tx`) registers the undo of exactly that write, so a
 * rolled-back staff write restores only the rows it saved and never touches other executions' rows.
 */
export class InMemoryInventoryItemRepository implements InventoryItemRepository, StockLevelReader {
  private readonly store = new Map<string, Map<string, InventoryItem>>();
  private readonly outbox: OutboxWriter;
  private readonly context: EventContext;

  constructor(deps: InMemoryInventoryItemRepositoryDeps) {
    this.outbox = deps.outbox;
    this.context = deps.context;
  }

  async save(item: InventoryItem, tenantId: string, tx?: unknown): Promise<void> {
    let bucket = this.store.get(tenantId);
    if (bucket === undefined) {
      bucket = new Map();
      this.store.set(tenantId, bucket);
    }
    const events = item.pullDomainEvents();
    const id = item.id.toString();
    const previous = bucket.get(id);
    const written = cloneItem(item);
    bucket.set(id, written);
    const target = bucket;
    journalWrite(tx, () => {
      // only undo our own write: if another execution replaced the row since, leave theirs in place
      if (target.get(id) !== written) return;
      if (previous === undefined) target.delete(id);
      else target.set(id, previous);
    });
    await this.outbox.write(events, { ...this.context, tenantId }, tx);
  }

  async findById(id: string, tenantId: string): Promise<InventoryItem | null> {
    const found = this.store.get(tenantId)?.get(id);
    return found === undefined ? null : cloneItem(found);
  }

  async findByProductAndWarehouse(
    productId: string,
    warehouseId: string,
    tenantId: string,
    _tx?: unknown,
    variantId?: string,
  ): Promise<InventoryItem | null> {
    const rows = [...(this.store.get(tenantId)?.values() ?? [])]
      .filter((item) => item.product.value === productId && item.warehouseId.value === warehouseId)
      .map(cloneItem);
    return resolveStockRow(rows, variantId);
  }

  async findByProduct(productId: string, tenantId: string): Promise<readonly InventoryItem[]> {
    return [...(this.store.get(tenantId)?.values() ?? [])]
      .filter((item) => item.product.value === productId)
      .map(cloneItem);
  }

  /** Wave 3a-2 T3-B: the physical rows of many products (no reservations), tenant-scoped, optionally one location. */
  findLevels(query: StockLevelQuery, tenantId: string): Promise<readonly StockLevelRecord[]> {
    const wanted = new Set(query.productIds);
    return Promise.resolve(
      [...(this.store.get(tenantId)?.values() ?? [])]
        .filter(
          (item) =>
            wanted.has(item.product.value) &&
            (query.warehouseId === undefined || item.warehouseId.value === query.warehouseId),
        )
        .map((item) => ({
          itemId: item.id.toString(),
          productId: item.product.value,
          variantId: item.variantRef,
          warehouseId: item.warehouseId.value,
          onHand: item.stockLevel.onHand,
          reserved: item.stockLevel.reserved,
        })),
    );
  }

  /** Scaffolding for A3's saga-activity idempotency (Sprint A0 precondition); not yet called by any use case. */
  async findByReservationReference(
    itemId: string,
    reference: string,
    tenantId: string,
  ): Promise<InventoryItem | null> {
    const item = this.store.get(tenantId)?.get(itemId);
    if (item === undefined) return null;
    const hasMatch = item.reservations.some((r) => r.reference === reference);
    return hasMatch ? cloneItem(item) : null;
  }

  async list(page: CursorPage, tenantId: string): Promise<Paginated<InventoryItem>> {
    const limit = normalizePageSize(page.first);
    const all = [...(this.store.get(tenantId)?.values() ?? [])].sort((a, b) =>
      a.id.toString().localeCompare(b.id.toString()),
    );
    const after = page.after;
    const startIndex =
      after === undefined ? 0 : all.findIndex((i) => i.id.toString() === after) + 1;
    const rows = all.slice(startIndex, startIndex + limit + 1).map(cloneItem);
    return buildPaginatedPage(rows, limit, (i) => i.id.toString());
  }
}
