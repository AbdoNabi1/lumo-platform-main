import type { CursorPage, Paginated } from "@platform/types";
import type { Order, OrderStatus } from "./order";

/** The largest page any order list read may ask for (export pages are 250; GET /orders caps at 100 itself). */
export const ORDER_LIST_MAX_PAGE_SIZE = 250;

/**
 * A page request with optional filters, additive over the base {@link CursorPage}. `status` matches the
 * current lifecycle status (derived, never stored). `search` matches the order number, customer ref,
 * shipping recipient name or phone. Order operations Part 1 adds Shopify's tab predicates — each one
 * the exact SQL twin of a pure function in `order-statuses.ts`.
 */
export interface OrderListQuery extends CursorPage {
  readonly status?: OrderStatus;
  readonly search?: string;
  /** true = only archived, false = only not archived, absent = both. */
  readonly archived?: boolean;
  /** true = `isOpenOrder` (never cancelled, not closed); false = the opposite. */
  readonly open?: boolean;
  /**
   * `derivePaymentStatus(history, refunds) === value`. `partially_refunded` = recorded completed refunds
   * that do not cover the total and no legacy refunded event; `pending` also excludes every order with a
   * positive recorded refund sum.
   */
  readonly paymentStatus?: "pending" | "partially_refunded";
  /** Only these orders (an export of a selection, a bulk action); unknown ids match nothing. */
  readonly ids?: readonly string[];
  /** Inclusive lower bound on the entry event's time (`placed`/`created`). */
  readonly createdFrom?: Date;
  /** Exclusive upper bound on the entry event's time. */
  readonly createdTo?: Date;
  /** Order operations Part 2: only orders carrying EVERY one of these tags (case-insensitive). */
  readonly tags?: readonly string[];
}

/**
 * Read port: the order placed for a checkout session. Separate from {@link OrderRepository} so only the
 * implementations that serve the checkout flow carry it. Tenant-scoped, like every read.
 */
export interface CheckoutOrderLookup {
  /**
   * The oldest order of this tenant whose `checkoutRef` is the session and that is NOT cancelled, or
   * `null`. A cancelled order does not count: Checkout cancels the order it just placed when the stock
   * cannot be held and leaves the session open, so the shopper completing again legitimately gets a new
   * one. `orders.orders.checkout_ref` carries no unique constraint, so this is a guard, not a lock.
   */
  findLiveByCheckoutRef(checkoutRef: string, tenantId: string, tx?: unknown): Promise<Order | null>;
}

/** One order line as the fulfilment quantity accounting needs it (never prices, never names). */
export interface OrderLineSummary {
  /** The order item's id — the canonical line ref a fulfilment item points at. */
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  /** Net of the units refunded before they shipped; a line with none left is not listed. */
  readonly quantity: number;
}

/**
 * Read port (wave 3b-1b-2): the lines of MANY orders in ONE tenant-scoped read — Home's "orders to
 * fulfill" only has order ids, and no other Orders read returns lines by ids (the list hydrates
 * events and caps its page at 250). Ids this tenant does not own are simply absent from the answer.
 */
export interface OrderLinesQuery {
  linesOfOrders(
    orderIds: readonly string[],
    tenantId: string,
    tx?: unknown,
  ): Promise<ReadonlyMap<string, readonly OrderLineSummary[]>>;
}

/** Persistence port for {@link Order}. Implemented in infrastructure. The optional `tx` scopes the call to the caller's transaction (ADR-0003). ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface OrderRepository {
  /** Never writes the lines of a stored order: see {@link saveEdited}. */
  save(order: Order, tenantId: string, tx?: unknown): Promise<void>;
  /** A stored order with its new lines (`Order.applyEdit`), by optimistic lock, in the caller's `tx`. */
  saveEdited(order: Order, tenantId: string, tx?: unknown): Promise<void>;
  findById(id: string, tenantId: string, tx?: unknown): Promise<Order | null>;
  /** Cursor page, most-recently-placed first (id is UUIDv7 — time-ordered, D-022). */
  list(query: OrderListQuery, tenantId: string, tx?: unknown): Promise<Paginated<Order>>;
}
