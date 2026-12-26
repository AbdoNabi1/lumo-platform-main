import { runReadScoped, type Database, type TransactionClient } from "@platform/db";
import type { EventContext, OutboxWriter } from "@platform/messaging";
import { buildPaginatedPage, decodeCursor } from "@platform/repository";
import type { Paginated } from "@platform/types";
import { ConcurrencyError, logger, UnexpectedError } from "@platform/utils";
import { Prisma } from "@prisma/client";
import type { Order } from "../domain/order";
import type { RefundedUnits } from "../domain/order-item";
import {
  REFUND_STATES_HOLDING_UNITS,
  refundedUnitsOf,
  type RefundLineSource,
  type RefundRequestState,
} from "../domain/order-refund-request";
import type {
  CheckoutOrderLookup,
  OrderLinesQuery,
  OrderLineSummary,
  OrderListQuery,
  OrderRepository,
} from "../domain/order-repository";
import {
  orderListWhere,
  orderPageSize,
  RECIPIENT_SEARCH_CAP,
  recipientSearchWhere,
  uuidsOf,
  type OrderRefundFacts,
} from "./order-list-where";
import {
  PARTIALLY_REFUNDED_ORDER_IDS_SQL,
  REFUND_RECORDED_ORDER_IDS_SQL,
} from "./order-refund-sql";
import { RefundFactsUnavailableError } from "../domain/refund-facts-unavailable.error";
import { OrderMapper } from "./order.mapper";

/**
 * Hard cap on rows scanned per `list()` call when a `status` filter is active (Phase 2
 * admin-web productization). Status is derived from `order_events`, never a stored column
 * (see the class doc), so filtering by it can't be pushed into a single indexed WHERE — this
 * repository instead walks the same `id desc` pages `list()` already fetches, hydrating each
 * row (which reconstructs `history` anyway) and filtering in application code. The cap bounds
 * worst-case latency on a tenant with many non-matching orders; `fetchStatusFilteredPage`
 * documents how pagination stays correct (no skipped/duplicated rows) when the cap is hit
 * before a full page of matches is found.
 */
const STATUS_FILTER_SCAN_CAP = 500;

const NO_UNITS: ReadonlyMap<string, RefundedUnits> = new Map();

export interface PrismaOrderRepositoryDeps {
  readonly prisma: Database;
  readonly outbox: OutboxWriter<TransactionClient>;
  readonly context: EventContext;
}

/** Prisma requires an explicit SQL-NULL sentinel for nullable `Json?` columns — bare `null` is ambiguous. */
function jsonOrDbNull(value: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull {
  return value === null ? Prisma.DbNull : (value as Prisma.InputJsonValue);
}

/**
 * Production `OrderRepository` on the `orders` schema. Writes REQUIRE the unit of work's
 * transaction client (ADR-0003) so the aggregate rows and the outbox append commit atomically;
 * reads use it when supplied (read-your-writes inside a transaction). Optimistic locking: updates
 * are `WHERE id AND tenant_id AND version`; zero affected rows ⇒ `ConcurrencyError` — no retry,
 * no silent overwrite. Order status is never stored — the append-only `order_events` rows are
 * the record and rehydration derives it (G-12).
 */
export class PrismaOrderRepository
  implements OrderRepository, CheckoutOrderLookup, OrderLinesQuery
{
  private readonly deps: PrismaOrderRepositoryDeps;

  constructor(deps: PrismaOrderRepositoryDeps) {
    this.deps = deps;
  }

  async save(order: Order, tenantId: string, tx?: unknown): Promise<void> {
    const client = this.requireTx(tx);
    const row = OrderMapper.toOrderRow(order, tenantId);

    if (order.version === 0) {
      // First persistence: version 1 on disk (fresh aggregates are always in-memory version 0).
      await client.order.create({
        data: {
          ...row,
          billingAddress: jsonOrDbNull(row.billingAddress),
          totals: jsonOrDbNull(row.totals),
        },
      });
      await client.orderItem.createMany({ data: OrderMapper.toItemRows(order, tenantId) });
      await client.orderShippingAddress.create({ data: OrderMapper.toAddressRow(order, tenantId) });
      await client.orderEvent.createMany({ data: OrderMapper.toEventRows(order, tenantId) });
    } else {
      await this.updateRow(client, order, tenantId);
    }

    await this.writeEvents(client, order, tenantId);
  }

  /**
   * Stores an edited order (`Order.applyEdit`): like `save`, and its lines too. The version check comes first, so of
   * two edits of one version the second writes nothing.
   */
  async saveEdited(order: Order, tenantId: string, tx?: unknown): Promise<void> {
    const client = this.requireTx(tx);
    await this.updateRow(client, order, tenantId);

    const orderId = order.id.toString();
    const stored = await client.orderItem.findMany({
      where: { orderId, tenantId },
      select: { id: true, quantity: true, discountMinor: true },
    });
    const before = new Map(stored.map((line) => [line.id, line]));
    const lines = OrderMapper.toItemRows(order, tenantId);
    const kept = new Set(lines.map((line) => line.id));

    const deleted = await client.orderItem.deleteMany({
      where: { tenantId, orderId, id: { notIn: [...kept] } },
    });
    this.expectRows(deleted.count, stored.filter((line) => !kept.has(line.id)).length, orderId);
    for (const { id, quantity, discountMinor } of lines) {
      const old = before.get(id);
      if (old === undefined) continue;
      if (old.quantity === quantity && old.discountMinor === discountMinor) continue;
      const changed = await client.orderItem.updateMany({
        where: { id, tenantId, orderId },
        data: { quantity, discountMinor },
      });
      this.expectRows(changed.count, 1, orderId);
    }
    const added = lines.filter((line) => !before.has(line.id));
    if (added.length > 0) await client.orderItem.createMany({ data: added });

    await this.writeEvents(client, order, tenantId);
  }

  private expectRows(count: number, expected: number, orderId: string): void {
    if (count !== expected) {
      throw new ConcurrencyError(`The lines of order ${orderId} were modified concurrently`);
    }
  }

  /** The order row of a stored order, by optimistic lock. */
  private async updateRow(
    client: TransactionClient,
    order: Order,
    tenantId: string,
  ): Promise<void> {
    const row = OrderMapper.toOrderRow(order, tenantId);
    const updated = await client.order.updateMany({
      where: { id: order.id.toString(), tenantId, version: order.version },
      data: {
        checkoutRef: row.checkoutRef,
        paymentRef: row.paymentRef,
        fulfillmentRef: row.fulfillmentRef,
        billingAddress: jsonOrDbNull(row.billingAddress),
        totals: jsonOrDbNull(row.totals),
        version: { increment: 1 },
      },
    });
    if (updated.count === 0) {
      throw new ConcurrencyError(
        `Order ${order.id.toString()} was modified concurrently (expected version ${order.version})`,
      );
    }
  }

  /** The history rows not yet stored and the events not yet published. */
  private async writeEvents(
    client: TransactionClient,
    order: Order,
    tenantId: string,
  ): Promise<void> {
    // Append-only history: only entries not yet persisted insert (PK = event id).
    await client.orderEvent.createMany({
      data: OrderMapper.toEventRows(order, tenantId),
      skipDuplicates: true,
    });
    await this.deps.outbox.write(
      order.pullDomainEvents(),
      { ...this.deps.context, tenantId },
      client,
    );
  }

  /** ADR-0014: `tenantId` is an explicit parameter; reuse the caller's `tx` if given, else scope via `runReadScoped`. */
  async findById(id: string, tenantId: string, tx?: unknown): Promise<Order | null> {
    return this.scoped(tenantId, tx, (client) => this.findByIdWith(client, id, tenantId));
  }

  private async findByIdWith(
    client: TransactionClient,
    id: string,
    tenantId: string,
  ): Promise<Order | null> {
    const row = await client.order.findFirst({
      where: { id, tenantId },
      include: {
        items: true,
        events: { orderBy: { occurredAt: "asc" } },
      },
    });
    if (row === null) {
      return null;
    }
    const address = await client.orderShippingAddress.findFirst({
      where: { orderId: id, tenantId },
    });
    if (address === null) {
      throw new UnexpectedError(
        `Corrupt orders data: order ${id} is missing its shipping-address row`,
      );
    }
    const refunded = await this.refundedUnits(client, tenantId, [row.id]);
    return OrderMapper.toDomain(
      {
        ...row,
        billingAddress: row.billingAddress as OrderRowBillingAddress | null,
        totals: row.totals as OrderRowTotals | null,
      },
      row.items,
      row.events,
      address,
    ).withRefundedUnits(refunded.get(row.id) ?? NO_UNITS);
  }

  /**
   * The units refunds took from each of these orders, in one read. A required fact: when it cannot be read
   * the order read fails, because an order shown without it would offer refunded units to be shipped.
   */
  private async refundedUnits(
    client: Database | TransactionClient,
    tenantId: string,
    orderIds: readonly string[],
  ): Promise<ReadonlyMap<string, ReadonlyMap<string, RefundedUnits>>> {
    const rows = await client.orderRefundRequest.findMany({
      where: {
        tenantId,
        orderId: { in: [...orderIds] },
        state: { in: [...REFUND_STATES_HOLDING_UNITS] },
      },
      select: {
        orderId: true,
        state: true,
        lines: { select: { orderItemId: true, source: true, quantity: true } },
      },
    });
    const byOrder = new Map<string, Parameters<typeof refundedUnitsOf>[0][number][]>();
    for (const { orderId, state, lines } of rows) {
      const requests = byOrder.get(orderId) ?? [];
      byOrder.set(orderId, requests);
      requests.push({
        // Both columns are pinned by the tables' CHECKs.
        state: state as RefundRequestState,
        lines: lines.map(({ orderItemId, source, quantity }) => ({
          orderItemId,
          from: source as RefundLineSource,
          quantity,
        })),
      });
    }
    return new Map([...byOrder].map(([orderId, requests]) => [orderId, refundedUnitsOf(requests)]));
  }

  /**
   * Wave 3b-1b-2: the lines of every given order in ONE tenant-scoped `order_items` read (no events, no
   * addresses — Home only needs quantities). Another tenant's order id answers nothing: both the explicit
   * `tenantId` filter and RLS apply. `orderId` is a UUID column: a value that is not one cannot match
   * any order, so it is dropped before the query instead of failing the whole batch.
   */
  async linesOfOrders(
    orderIds: readonly string[],
    tenantId: string,
    tx?: unknown,
  ): Promise<ReadonlyMap<string, readonly OrderLineSummary[]>> {
    const wanted = uuidsOf(orderIds);
    const grouped = new Map<string, OrderLineSummary[]>();
    if (wanted.length === 0) return grouped;
    const { rows, refunded } = await this.scoped(tenantId, tx, async (client) => ({
      rows: await client.orderItem.findMany({
        where: { tenantId, orderId: { in: wanted } },
        select: { id: true, orderId: true, productRef: true, variantRef: true, quantity: true },
        orderBy: [{ orderId: "asc" }, { id: "asc" }],
      }),
      refunded: await this.refundedUnits(client, tenantId, wanted),
    }));
    for (const row of rows) {
      // An order with no units left still answers, with no lines: absent means "not this tenant's order".
      const bucket = grouped.get(row.orderId) ?? [];
      grouped.set(row.orderId, bucket);
      const removed = refunded.get(row.orderId)?.get(row.id)?.unfulfilled ?? 0;
      if (row.quantity <= removed) continue;
      bucket.push({
        orderItemRef: row.id,
        productRef: row.productRef,
        variantRef: row.variantRef,
        quantity: row.quantity - removed,
      });
    }
    return grouped;
  }

  /**
   * The oldest order of the tenant placed for this checkout session that is not cancelled (status is
   * derived from the events, so it is read after hydrating; a session has one or two rows at most).
   * `checkout_ref` has no unique constraint and no index: this reads the tenant's rows by that column
   * (RLS plus the explicit `tenantId` below), and is a guard against a duplicate, not a lock.
   */
  async findLiveByCheckoutRef(
    checkoutRef: string,
    tenantId: string,
    tx?: unknown,
  ): Promise<Order | null> {
    return this.scoped(tenantId, tx, async (client) => {
      const rows = await client.order.findMany({
        where: { tenantId, checkoutRef },
        include: { items: true, events: { orderBy: { occurredAt: "asc" } } },
        orderBy: { id: "asc" },
      });
      const orders = await this.hydrate(client, tenantId, rows);
      return orders.find((order) => order.status !== "cancelled") ?? null;
    });
  }

  /**
   * Most-recently-placed-first cursor page. Sorts on `id` (UUIDv7, time-ordered — D-022) rather
   * than `created_at`, matching `PrismaProductRepository.list`'s cursor technique — just walked in
   * the opposite direction (`desc` + `lt`, since "recent" reads newest-first, vs. Product's
   * oldest-first `asc` + `gt`). `buildPaginatedPage` only needs each row's own sort key, so it
   * works unchanged in either direction. Reconstructs full aggregates (batching the one-row-per-
   * order shipping address lookup instead of N+1, since `findById` fetches it separately) — this
   * mirrors Product's `list()`, which also rehydrates full aggregates rather than a shortcut shape.
   *
   * Order operations Part 1: the list tabs' predicates (`archived`, `open`, `paymentStatus`, `ids`,
   * `createdFrom`/`createdTo`) are pushed into SQL by {@link orderListWhere} — `archived_at` checks plus
   * `EXISTS`/`NOT EXISTS` over `order_events`, built from the same event-type sets the pure status
   * functions read — and `search` also matches the shipping recipient's name and phone (a capped
   * first query on `order_shipping_addresses`, see {@link recipientSearchWhere}). Pages are capped by
   * {@link orderPageSize} (250, for export), not the generic 100.
   */
  async list(query: OrderListQuery, tenantId: string, tx?: unknown): Promise<Paginated<Order>> {
    return this.scoped(tenantId, tx, (client) => this.listWith(client, query, tenantId));
  }

  private async listWith(
    client: TransactionClient,
    query: OrderListQuery,
    tenantId: string,
  ): Promise<Paginated<Order>> {
    const limit = orderPageSize(query.first);
    const after = query.after !== undefined ? decodeCursor(query.after) : undefined;
    const search = query.search?.trim() ?? "";
    const recipientOrderIds =
      search.length > 0 ? await this.recipientMatches(client, tenantId, search) : [];
    const refundFacts = await this.refundFactsFor(client, tenantId, query);

    if (query.status !== undefined) {
      return this.fetchStatusFilteredPage(
        client,
        tenantId,
        after,
        limit,
        query.status,
        query,
        recipientOrderIds,
        refundFacts,
      );
    }

    const orders = await this.fetchOrders(
      client,
      tenantId,
      after,
      limit + 1,
      query,
      recipientOrderIds,
      refundFacts,
    );
    return buildPaginatedPage(orders, limit, (order) => order.id.toString());
  }

  /**
   * The money record's half of the payment-status predicates (step one of a two-step read, like the
   * recipient search): the Unpaid list excludes every order with a positive recorded refund sum, and the
   * partially-refunded filter selects the orders whose recorded refunds are below the total. A raw
   * query: Prisma has no `where` comparing a sum to `totals`, and the refunds table has no relation to
   * `orders` (c1 §1). Both statements name the tenant on every table (see `order-refund-sql.ts`).
   */
  private async refundFactsFor(
    client: Database | TransactionClient,
    tenantId: string,
    query: OrderListQuery,
  ): Promise<OrderRefundFacts> {
    if (query.paymentStatus === "pending") {
      const rows = await this.requiredRefundIds(
        client,
        REFUND_RECORDED_ORDER_IDS_SQL(tenantId),
        tenantId,
      );
      return { recordedOrderIds: rows, partialOrderIds: [] };
    }
    if (query.paymentStatus === "partially_refunded") {
      const rows = await this.requiredRefundIds(
        client,
        PARTIALLY_REFUNDED_ORDER_IDS_SQL(tenantId),
        tenantId,
      );
      return { recordedOrderIds: [], partialOrderIds: rows };
    }
    return { recordedOrderIds: [], partialOrderIds: [] };
  }

  /**
   * The refund-ID query is a REQUIRED fact of the predicate: when it fails the list fails with the named
   * {@link RefundFactsUnavailableError} (cause logged here, never attached) — it is never answered with an
   * empty id set, which would list refunded orders as unpaid or hide partially refunded ones.
   */
  private async requiredRefundIds(
    client: Database | TransactionClient,
    statement: Prisma.Sql,
    tenantId: string,
  ): Promise<string[]> {
    try {
      const rows = await client.$queryRaw<{ readonly id: string }[]>(statement);
      return rows.map((row) => row.id);
    } catch (error) {
      logger.error("order list: refund id query failed", {
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw new RefundFactsUnavailableError();
    }
  }

  /** Step one of the recipient search (spec §1.3): the orders whose shipping recipient name or phone matches, capped. */
  private async recipientMatches(
    client: Database | TransactionClient,
    tenantId: string,
    search: string,
  ): Promise<readonly string[]> {
    const rows = await client.orderShippingAddress.findMany({
      // The tenant is restated here so `check-prisma-tenant-where` can read it at the call site.
      where: { ...recipientSearchWhere(search, tenantId), tenantId },
      select: { orderId: true },
      // Newest first, so when the cap bites the kept set is deterministic (and the recent orders win).
      orderBy: { orderId: "desc" },
      take: RECIPIENT_SEARCH_CAP,
    });
    return rows.map((row) => row.orderId);
  }

  /**
   * Scans `id desc` pages (each already hydrated by `fetchOrders`, `history` included) until
   * `limit + 1` orders match `status`, the table is exhausted, or `STATUS_FILTER_SCAN_CAP` rows
   * have been examined. Pagination stays correct even when the cap is hit mid-scan: `endCursor`
   * is the last row EXAMINED (not the last match), so a follow-up call with that cursor resumes
   * scanning exactly where this one stopped — no order is ever skipped or double-counted, even
   * though a single "page" may come back with fewer than `limit` items while more matches exist
   * further back.
   */
  private async fetchStatusFilteredPage(
    client: Database | TransactionClient,
    tenantId: string,
    after: string | undefined,
    limit: number,
    status: string,
    query: OrderListQuery,
    recipientOrderIds: readonly string[],
    refundFacts: OrderRefundFacts,
  ): Promise<Paginated<Order>> {
    // An export page (250) must not turn one batch into 1,000 hydrated rows: never batch past the cap.
    const batchSize = Math.min(Math.max(limit * 4, 50), STATUS_FILTER_SCAN_CAP);
    const matches: Order[] = [];
    let cursor = after;
    let scanned = 0;
    let exhausted = false;

    while (matches.length <= limit && scanned < STATUS_FILTER_SCAN_CAP) {
      const batch = await this.fetchOrders(
        client,
        tenantId,
        cursor,
        batchSize,
        query,
        recipientOrderIds,
        refundFacts,
      );
      if (batch.length === 0) {
        exhausted = true;
        break;
      }
      for (const order of batch) {
        if (order.status === status && matches.length <= limit) {
          matches.push(order);
        }
      }
      scanned += batch.length;
      cursor = batch[batch.length - 1]?.id.toString();
      if (batch.length < batchSize) {
        exhausted = true;
        break;
      }
    }

    if (matches.length > limit) {
      const items = matches.slice(0, limit);
      return {
        items,
        pageInfo: { hasNextPage: true, endCursor: items[items.length - 1]?.id.toString() ?? null },
      };
    }
    return {
      items: matches,
      pageInfo: {
        hasNextPage: !exhausted,
        endCursor: exhausted
          ? (matches[matches.length - 1]?.id.toString() ?? null)
          : (cursor ?? null),
      },
    };
  }

  /** Fetches `take` orders (fully hydrated), `id desc`, filtered by {@link orderListWhere}. Shared by the unfiltered and status-filtered paths. */
  private async fetchOrders(
    client: Database | TransactionClient,
    tenantId: string,
    after: string | undefined,
    take: number,
    query: OrderListQuery,
    recipientOrderIds: readonly string[],
    refundFacts: OrderRefundFacts,
  ): Promise<Order[]> {
    const rows = await client.order.findMany({
      // The tenant is restated here so `check-prisma-tenant-where` can read it at the call site.
      where: {
        ...orderListWhere(query, tenantId, after, recipientOrderIds, refundFacts),
        tenantId,
      },
      include: { items: true, events: { orderBy: { occurredAt: "asc" } } },
      orderBy: { id: "desc" },
      take,
    });
    return this.hydrate(client, tenantId, rows);
  }

  /** Rebuilds the aggregates of already-read order rows (one batched read of their shipping addresses). */
  private async hydrate(
    client: Database | TransactionClient,
    tenantId: string,
    rows: readonly OrderRowWithRelations[],
  ): Promise<Order[]> {
    if (rows.length === 0) {
      return [];
    }

    const addresses = await client.orderShippingAddress.findMany({
      where: { orderId: { in: rows.map((row) => row.id) }, tenantId },
    });
    const addressByOrderId = new Map(addresses.map((address) => [address.orderId, address]));
    const refunded = await this.refundedUnits(
      client,
      tenantId,
      rows.map((row) => row.id),
    );

    return rows.map((row) => {
      const address = addressByOrderId.get(row.id);
      if (address === undefined) {
        throw new UnexpectedError(
          `Corrupt orders data: order ${row.id} is missing its shipping-address row`,
        );
      }
      return OrderMapper.toDomain(
        {
          ...row,
          billingAddress: row.billingAddress as OrderRowBillingAddress | null,
          totals: row.totals as OrderRowTotals | null,
        },
        row.items,
        row.events,
        address,
      ).withRefundedUnits(refunded.get(row.id) ?? NO_UNITS);
    });
  }

  /** Reuses the caller's `tx` if given, else scopes a read via `runReadScoped` (ADR-0014). */
  private scoped<T>(
    tenantId: string,
    tx: unknown,
    run: (client: TransactionClient) => Promise<T>,
  ): Promise<T> {
    return tx !== undefined && tx !== null
      ? run(tx as TransactionClient)
      : runReadScoped(this.deps.prisma, tenantId, run);
  }

  private requireTx(tx: unknown): TransactionClient {
    if (tx === undefined || tx === null) {
      throw new Error(
        "PrismaOrderRepository.save requires the unit of work's transaction client (ADR-0003).",
      );
    }
    return tx as TransactionClient;
  }
}

type OrderRowWithRelations = Prisma.OrderGetPayload<{
  include: { items: true; events: true };
}>;

interface OrderRowBillingAddress {
  readonly line1: string;
  readonly city: string;
  readonly postalCode: string;
  readonly country: string;
  /** Plan 3A: absent on billing JSON written before the recipient was captured. */
  readonly recipientName?: string | null;
  readonly phone?: string | null;
  readonly line2?: string | null;
}
interface OrderRowTotals {
  readonly subtotalMinor: number;
  readonly taxMinor: number;
  readonly shippingMinor: number;
  readonly discountMinor: number;
  readonly totalMinor: number;
  readonly currency: string;
}
