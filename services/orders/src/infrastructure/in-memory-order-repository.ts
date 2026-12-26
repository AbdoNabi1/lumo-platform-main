import type { EventContext, OutboxWriter } from "@platform/messaging";
import { buildPaginatedPage, decodeCursor } from "@platform/repository";
import type { Paginated } from "@platform/types";
import { ConcurrencyError } from "@platform/utils";
import { Order } from "../domain/order";
import type { RefundedUnits } from "../domain/order-item";
import { netLinesOf } from "../domain/order-net-lines";
import type {
  CheckoutOrderLookup,
  OrderLinesQuery,
  OrderLineSummary,
  OrderListQuery,
  OrderRepository,
} from "../domain/order-repository";
import { matchesOrderSearch } from "../domain/order-search";
import { derivePaymentStatus, isOpenOrder } from "../domain/order-statuses";
import { tagKeyOf, type OrderTag } from "../domain/order-tags";
import { orderPageSize } from "./order-list-where";

export interface InMemoryOrderRepositoryDeps {
  readonly outbox: OutboxWriter;
  readonly context: EventContext;
  readonly refundSumFor?: (tenantId: string, orderId: string) => number;
  readonly refundedUnitsFor?: (
    tenantId: string,
    orderId: string,
  ) => ReadonlyMap<string, RefundedUnits>;
}

interface StoredTag extends OrderTag {
  /** Insertion order across the store — the in-memory twin of `created_at` ("first spelling wins"). */
  readonly seq: number;
}

function bucketOf<V>(store: Map<string, Map<string, V>>, tenantId: string): Map<string, V> {
  let bucket = store.get(tenantId);
  if (bucket === undefined) {
    bucket = new Map();
    store.set(tenantId, bucket);
  }
  return bucket;
}

/**
 * In-memory `OrderRepository`. Persists the aggregate and writes its events to the outbox on save.
 * ADR-0014: keyed by `(tenantId, orderId)`. Order operations Part 1: the archive timestamp is kept
 * BESIDE the aggregate (like the `archived_at` column beside the Prisma row) and `save()` never touches
 * it; `InMemoryOrderAnnotationRepository` writes it through {@link writeArchivedAt}.
 */
export class InMemoryOrderRepository
  implements OrderRepository, CheckoutOrderLookup, OrderLinesQuery
{
  private readonly store = new Map<string, Map<string, Order>>();
  private readonly lines = new Map<string, Map<string, Order["items"]>>();
  private readonly archived = new Map<string, Map<string, Date>>();
  private readonly notes = new Map<string, Map<string, string>>();
  private readonly tags = new Map<string, Map<string, StoredTag[]>>();
  private tagSeq = 0;
  private readonly outbox: OutboxWriter;
  private readonly context: EventContext;
  private readonly refundSumFor: (tenantId: string, orderId: string) => number;
  private readonly refundedUnitsFor: NonNullable<InMemoryOrderRepositoryDeps["refundedUnitsFor"]>;

  constructor(deps: InMemoryOrderRepositoryDeps) {
    this.outbox = deps.outbox;
    this.context = deps.context;
    this.refundSumFor = deps.refundSumFor ?? (() => 0);
    this.refundedUnitsFor = deps.refundedUnitsFor ?? (() => new Map());
  }

  async save(order: Order, tenantId: string, tx?: unknown): Promise<void> {
    const orderId = order.id.toString();
    bucketOf(this.store, tenantId).set(orderId, order);
    // Like Postgres: the lines are written once, with the order.
    const lines = bucketOf(this.lines, tenantId);
    if (!lines.has(orderId)) lines.set(orderId, order.items);
    await this.outbox.write(order.pullDomainEvents(), { ...this.context, tenantId }, tx);
  }

  /**
   * Stores the lines too, by optimistic lock: what is stored after is a copy one version on, so an order read before
   * is refused the next time.
   */
  async saveEdited(order: Order, tenantId: string, tx?: unknown): Promise<void> {
    const orderId = order.id.toString();
    const current = this.store.get(tenantId)?.get(orderId);
    if (current === undefined || current.version !== order.version) {
      throw new ConcurrencyError(
        `Order ${orderId} was modified concurrently (expected version ${order.version})`,
      );
    }
    bucketOf(this.store, tenantId).set(orderId, copyOf(order, order.items, order.version + 1));
    bucketOf(this.lines, tenantId).set(orderId, order.items);
    await this.outbox.write(order.pullDomainEvents(), { ...this.context, tenantId }, tx);
  }

  /** The order as storage has it: its lines are the ones last written, whatever was done to the object since. */
  private stored(orderId: string, tenantId: string): Order | undefined {
    const order = this.store.get(tenantId)?.get(orderId);
    const lines = this.lines.get(tenantId)?.get(orderId);
    if (order === undefined || lines === undefined || order.items === lines) return order;
    return copyOf(order, lines, order.version);
  }

  /** Every order of one shop: the source of the offline sales read model (`InMemorySalesSummaryQuery`). */
  ordersOf(tenantId: string): readonly Order[] {
    return [...(this.store.get(tenantId)?.keys() ?? [])].flatMap((orderId) => {
      const order = this.stored(orderId, tenantId);
      return order === undefined ? [] : [this.withUnits(order, tenantId)];
    });
  }

  private withUnits(order: Order, tenantId: string): Order {
    return order.withRefundedUnits(this.refundedUnitsFor(tenantId, order.id.toString()));
  }

  hasOrder(orderId: string, tenantId: string): boolean {
    return this.store.get(tenantId)?.has(orderId) === true;
  }

  archivedAtOf(orderId: string, tenantId: string): Date | null {
    return this.archived.get(tenantId)?.get(orderId) ?? null;
  }

  /** Sets (Date) or clears (null) the archive timestamp; false when this shop has no such order (an UPDATE that matched no row). */
  writeArchivedAt(orderId: string, tenantId: string, archivedAt: Date | null): boolean {
    if (!this.hasOrder(orderId, tenantId)) return false;
    let bucket = this.archived.get(tenantId);
    if (bucket === undefined) {
      bucket = new Map();
      this.archived.set(tenantId, bucket);
    }
    if (archivedAt === null) bucket.delete(orderId);
    else bucket.set(orderId, archivedAt);
    return true;
  }

  noteOf(orderId: string, tenantId: string): string | null {
    return this.notes.get(tenantId)?.get(orderId) ?? null;
  }

  /** Sets or clears the note; false when this shop has no such order (an UPDATE that matched no row). */
  writeNote(orderId: string, tenantId: string, note: string | null): boolean {
    if (!this.hasOrder(orderId, tenantId)) return false;
    const bucket = bucketOf(this.notes, tenantId);
    if (note === null) bucket.delete(orderId);
    else bucket.set(orderId, note);
    return true;
  }

  tagsOf(orderId: string, tenantId: string): readonly OrderTag[] {
    return (this.tags.get(tenantId)?.get(orderId) ?? []).map(({ tag, tagKey }) => ({
      tag,
      tagKey,
    }));
  }

  /** Replaces the order's whole tag set; a key it already had keeps its first spelling and time. */
  writeTags(orderId: string, tenantId: string, next: readonly OrderTag[]): boolean {
    if (!this.hasOrder(orderId, tenantId)) return false;
    const bucket = bucketOf(this.tags, tenantId);
    const current = new Map((bucket.get(orderId) ?? []).map((row) => [row.tagKey, row]));
    bucket.set(
      orderId,
      next.map((tag) => current.get(tag.tagKey) ?? { ...tag, seq: (this.tagSeq += 1) }),
    );
    return true;
  }

  /** Every tag row of one shop, with its order and write order (the source of `tagsInUse`). */
  tagRowsOf(tenantId: string): readonly {
    readonly orderId: string;
    readonly tag: string;
    readonly tagKey: string;
    readonly seq: number;
  }[] {
    return [...(this.tags.get(tenantId)?.entries() ?? [])].flatMap(([orderId, rows]) =>
      rows.map((row) => ({ orderId, ...row })),
    );
  }

  async findById(id: string, tenantId: string): Promise<Order | null> {
    const order = this.stored(id, tenantId);
    return order === undefined ? null : this.withUnits(order, tenantId);
  }

  findLiveByCheckoutRef(checkoutRef: string, tenantId: string): Promise<Order | null> {
    const matches = this.ordersOf(tenantId)
      .filter((order) => order.checkoutRef === checkoutRef && order.status !== "cancelled")
      .sort((a, b) => (a.id.toString() < b.id.toString() ? -1 : 1));
    return Promise.resolve(matches[0] ?? null);
  }

  /** The lines of every given order of this tenant (another tenant's ids answer nothing), one read. */
  linesOfOrders(
    orderIds: readonly string[],
    tenantId: string,
  ): Promise<ReadonlyMap<string, readonly OrderLineSummary[]>> {
    const grouped = new Map<string, readonly OrderLineSummary[]>();
    for (const id of new Set(orderIds)) {
      const order = this.stored(id, tenantId);
      if (order === undefined) continue;
      grouped.set(id, netLinesOf(this.withUnits(order, tenantId)));
    }
    return Promise.resolve(grouped);
  }

  /** Most-recently-placed-first cursor page, mirroring `PrismaOrderRepository.list` predicate for predicate. */
  async list(query: OrderListQuery, tenantId: string): Promise<Paginated<Order>> {
    const after = query.after !== undefined ? decodeCursor(query.after) : undefined;
    const limit = orderPageSize(query.first);
    const sorted = this.ordersOf(tenantId)
      .slice()
      .sort((a, b) => (a.id.toString() < b.id.toString() ? 1 : -1));
    const filtered = sorted.filter((order) => {
      const id = order.id.toString();
      return matchesQuery(order, query, {
        archivedAt: this.archivedAtOf(id, tenantId),
        completedMinor: this.refundSumFor(tenantId, id),
        tagKeys: new Set(this.tagsOf(id, tenantId).map((tag) => tag.tagKey)),
      });
    });
    const remaining =
      after !== undefined ? filtered.filter((order) => order.id.toString() < after) : filtered;
    return buildPaginatedPage(remaining.slice(0, limit + 1), limit, (order) => order.id.toString());
  }
}

/** The same order with these lines and this version. */
function copyOf(order: Order, items: Order["items"], version: number): Order {
  return Order.reconstitute(
    order.id,
    order.orderNumber,
    order.customerRef,
    order.currency,
    items,
    order.shippingAddress,
    order.history,
    version,
    {
      billingAddress: order.billingAddress,
      totals: order.totals,
      checkoutRef: order.checkoutRef,
      paymentRef: order.paymentRef,
      fulfillmentRef: order.fulfillmentRef,
    },
  );
}

function matchesQuery(
  order: Order,
  query: OrderListQuery,
  beside: {
    readonly archivedAt: Date | null;
    readonly tagKeys: ReadonlySet<string>;
    readonly completedMinor: number;
  },
): boolean {
  const archivedAt = beside.archivedAt;
  if (query.status !== undefined && order.status !== query.status) return false;
  if (query.search !== undefined && !matchesOrderSearch(order, query.search)) return false;
  if (query.archived !== undefined && (archivedAt !== null) !== query.archived) return false;
  if (query.open !== undefined && isOpenOrder(order.history) !== query.open) return false;
  if (
    query.paymentStatus !== undefined &&
    derivePaymentStatus(order.history, {
      completedMinor: beside.completedMinor,
      paidMinor: order.totalAmount().amountMinor,
    }) !== query.paymentStatus
  ) {
    return false;
  }
  if (query.ids !== undefined && !query.ids.includes(order.id.toString())) return false;
  const placedAt = order.history[0]?.occurredAt;
  if (query.createdFrom !== undefined && (placedAt === undefined || placedAt < query.createdFrom)) {
    return false;
  }
  if (query.createdTo !== undefined && (placedAt === undefined || placedAt >= query.createdTo)) {
    return false;
  }
  if (query.tags !== undefined) {
    const wanted = query.tags.map(tagKeyOf).filter((key) => key.length > 0);
    if (!wanted.every((key) => beside.tagKeys.has(key))) return false;
  }
  return true;
}
