import type { Clock, Principal } from "@platform/contracts";
import type { FulfillmentController } from "@platform/fulfillment";
import {
  type OrderController,
  type OrderTimelineEntry,
  previousSalesRange,
} from "@platform/orders";
import type { PaymentController } from "@platform/payments";
import { logger } from "@platform/utils";
import type { AdminGuard } from "./admin-guard";
import type { AdminResponse } from "./admin-response";
import { BULK_ACTION_PERMISSIONS, type BulkOrderAction } from "./bulk-order-actions";
import {
  finishPaidRefund,
  newRefundBalance,
  notRefundable,
  orderRefundKeyBase,
  PAYMENT_UNAVAILABLE,
  readIntentOf,
  readOrderMoney,
  recordCompletedRefund,
  REFUND_REFUSED,
  refundUnconfirmed,
  type UnconfirmedRefund,
} from "./order-refund-money";
import { refundFactsUnavailable } from "./refund-facts-unavailable";

export interface OrdersAdminControllerDeps {
  readonly orders: OrderController;
  /**
   * Plan 3B: the two read-only facts an order screen derives its Shopify-style statuses from. Both are
   * reached under `orders:read` — see {@link OrdersAdminController.fulfillmentsOfOrders}.
   */
  readonly fulfillment: Pick<FulfillmentController, "getByOrders" | "getAllByOrders">;
  readonly payments: Pick<
    PaymentController,
    "getPaymentIntent" | "refundLifecycle" | "getPaymentIntentsByIds"
  >;
  readonly guard: AdminGuard;
  /** Decides what a refund nobody sent still holds (`refundableMinorAt`). */
  readonly clock: Clock;
}

/** `attemptId` is one press of Refund, chosen by the caller: repeating it can never pay twice. */
export type OrderRefundInput = Parameters<OrderController["refund"]>[0] & {
  readonly attemptId?: string;
};

/**
 * A refusal the HTTP layer computes from facts only it can read (the refunded-order preflight): run AFTER
 * the facade authorized the principal and BEFORE the use case, so an unauthorized caller gets the 403 and
 * a refused entry reaches no outbound port. `undefined` lets the call proceed.
 */
export type OrderEntryPrecondition = () => Promise<AdminResponse | undefined>;

/** What a predicate list passes on unchanged: the caller is not allowed, or there is nothing to list. */
const LIST_REFUSALS_PASSED_ON: ReadonlySet<number> = new Set([401, 403, 404]);

/** Granted only by an admin's `*:*` (operators' `orders:*` does not match): delete anyone's comment (spec §2.2). */
export const COMMENT_MODERATION_PERMISSION = "comments:moderate";

/** What `orderTimeline` answers: the entries, and whether this viewer may delete others' comments. */
export interface OrderTimelineView {
  readonly entries: readonly OrderTimelineEntry[];
  readonly canModerate: boolean;
}

type WithoutActor<T> = Omit<T, "actorRef">;

/**
 * A deleted comment keeps its body for the audit trail, but the admin layer never hands it on
 * (global constraints, resolution 9). `toTimelineEntryDto` redacts too; this keeps the raw list safe
 * for any caller that does not go through the DTO.
 */
function withoutDeletedText(entry: OrderTimelineEntry): OrderTimelineEntry {
  return entry.deletedAt ? { ...entry, body: null } : entry;
}

/**
 * "Refund" on the order page (G-127), Shopify's model: the money moves through Payments and the ORDER's
 * money record learns about it; the order's lifecycle never changes.
 *
 *  1. The order's recorded refunds are a REQUIRED fact (they decide the payment status and the balance): a
 *     rejected read or a non-200 is a generic 503 before anything else happens — never "nothing refunded".
 *  2. A legacy order with no linked payment keeps today's path exactly (`orders.refund`, status `paid`
 *     only): there is no intent to refund against and no record to write.
 *  3. The linked intent is read ONCE, authoritatively. A refund that already belongs to this request is
 *     looked up BEFORE any fresh-attempt gate: with an `attemptId`, the one stored under exactly that key,
 *     whatever its status; without one (an older web build), this route's `pending` one. Completed answers
 *     again and makes sure the order has it, failed is refused, `pending` goes back to Payments with its own
 *     key and stored amount, which sends it only if it was never sent.
 *  4. Otherwise a new attempt. Any refund of this payment that was sent and is not confirmed refuses it first
 *     (M6), whoever made it. Then the intent must be captured|partially_refunded and the shared
 *     `refundableBalanceMinor`/`canRefundOrder` must allow a refund (409 `NOT_REFUNDABLE`; if the money is
 *     only held by a refund reserved less than 60 s ago, that one may still be sent: 409
 *     `REFUND_UNCONFIRMED`). The amount is the remaining balance. The key ends in the `attemptId`, else in
 *     the number of this route's earlier attempts.
 *  5. Payments answers 200 (paid), 202 (sent, not confirmed: 202 only to a caller with an `attemptId`, never
 *     a success) or a refusal. After 200 the refund is read back (its amount and time are the Payments row's)
 *     and recorded through `RecordOrderRefund` with the source classified from its authoritative key.
 *     No `refunded` history event, no order status change, no `OrderRefunded` event.
 *
 * Authorized as `orders:refund` alone: the payment refund is part of refunding the order, like the
 * payment reads in `paymentIntentOf` are part of reading it.
 */
async function refundOrderThroughPayments(
  orders: OrderController,
  payments: Pick<
    PaymentController,
    "getPaymentIntent" | "refundLifecycle" | "getPaymentIntentsByIds"
  >,
  { attemptId, ...input }: OrderRefundInput,
  now: Date,
): Promise<AdminResponse> {
  const { tenantId, orderId } = input;
  const facts = await readOrderMoney(orders, { tenantId, orderId });
  if ("refusal" in facts) return facts.refusal;
  const { order, paymentStatus } = facts.money;

  if (order.paymentRef === undefined) {
    // Legacy order with no linked payment: today's path, exactly — unless the money record already covers it.
    if (order.status !== "paid") return notRefundable("This order has no payment to refund");
    if (paymentStatus === "refunded") return notRefundable("Nothing left to refund on this order");
    return orders.refund(input);
  }

  const { paymentRef } = order;
  const read = await readIntentOf(payments, { tenantId, orderId, paymentRef });
  if ("refusal" in read) return read.refusal;
  const { intent } = read;

  // R1: the refund this request already has, BEFORE the fresh-attempt gates.
  const base = orderRefundKeyBase(orderId);
  const attempts = intent.refunds.filter((refund) => refund.idempotencyKey?.startsWith(base));
  const attemptKey = attemptId === undefined ? undefined : `${base}:${attemptId.toLowerCase()}`;
  const existing =
    attemptKey === undefined
      ? attempts.find((refund) => refund.status === "pending")
      : attempts.find((refund) => refund.idempotencyKey === attemptKey);

  let idempotencyKey: string;
  let amountMinor: number;
  if (existing?.idempotencyKey !== undefined) {
    if (existing.status === "completed") {
      return recordCompletedRefund(orders, input, order, existing);
    }
    if (existing.status === "failed") return REFUND_REFUSED;
    idempotencyKey = existing.idempotencyKey;
    amountMinor = existing.amount.amountMinor;
  } else {
    const gate = newRefundBalance(facts.money, intent, now);
    if ("refusal" in gate) return gate.refusal;
    idempotencyKey = attemptKey ?? `${base}:${attempts.length}`;
    amountMinor = gate.balanceMinor;
  }

  let refunded: AdminResponse;
  try {
    refunded = await payments.refundLifecycle({
      tenantId,
      paymentIntentId: paymentRef,
      amountMinor,
      currency: intent.amount.currency,
      idempotencyKey,
    });
  } catch {
    return PAYMENT_UNAVAILABLE;
  }
  if (refunded.status === 202) {
    const { refundId, amountMinor: heldMinor, currency } = refunded.body as UnconfirmedRefund;
    const unconfirmed = { refundId, amountMinor: heldMinor, currency };
    return attemptId === undefined
      ? refundUnconfirmed(unconfirmed)
      : { status: 202, body: { state: "unconfirmed", ...unconfirmed } };
  }
  if (refunded.status !== 200) return refunded;

  return finishPaidRefund(orders, payments, input, order, paymentRef, refunded);
}

/**
 * Wires the frozen **Orders** admin screen to the Orders context. Pure delegation — the screen's
 * `refund` action maps to `RefundOrder`, plus place/markPaid. Every action authorizes the acting
 * principal first (RBAC seam, ADR-0007; permissive until real RBAC lands). (Fulfillment + returns
 * are later growth-module concerns, not built.)
 */
export class OrdersAdminController {
  private readonly orders: OrderController;
  private readonly fulfillment: Pick<FulfillmentController, "getByOrders" | "getAllByOrders">;
  private readonly payments: Pick<
    PaymentController,
    "getPaymentIntent" | "refundLifecycle" | "getPaymentIntentsByIds"
  >;
  private readonly guard: AdminGuard;
  private readonly clock: Clock;

  constructor(deps: OrdersAdminControllerDeps) {
    this.orders = deps.orders;
    this.fulfillment = deps.fulfillment;
    this.payments = deps.payments;
    this.guard = deps.guard;
    this.clock = deps.clock;
  }

  async placeOrder(
    principal: Principal,
    input: Parameters<OrderController["place"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:place");
    if (denied) return denied;
    return this.orders.place(input);
  }

  async markOrderPaid(
    principal: Principal,
    input: Parameters<OrderController["markPaid"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:mark_paid");
    if (denied) return denied;
    return this.orders.markPaid(input);
  }

  async refundOrder(principal: Principal, input: OrderRefundInput): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:refund");
    if (denied) return denied;
    return refundOrderThroughPayments(this.orders, this.payments, input, this.clock.now());
  }

  async createFromCheckout(
    principal: Principal,
    input: Parameters<OrderController["createFromCheckout"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:create_from_checkout");
    if (denied) return denied;
    return this.orders.createFromCheckout(input);
  }

  async advanceOrder(
    principal: Principal,
    input: Parameters<OrderController["advance"]>[0],
    precondition?: OrderEntryPrecondition,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:advance");
    if (denied) return denied;
    const refused = await precondition?.();
    if (refused !== undefined) return refused;
    return this.orders.advance(input);
  }

  async requestPaymentCapture(
    principal: Principal,
    input: Parameters<OrderController["requestPaymentCapture"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:request_payment_capture");
    if (denied) return denied;
    return this.orders.requestPaymentCapture(input);
  }

  async requestFulfillment(
    principal: Principal,
    input: Parameters<OrderController["requestFulfillment"]>[0],
    precondition?: OrderEntryPrecondition,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:request_fulfillment");
    if (denied) return denied;
    const refused = await precondition?.();
    if (refused !== undefined) return refused;
    return this.orders.requestFulfillment(input);
  }

  async getOrder(
    principal: Principal,
    input: Parameters<OrderController["getOrder"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    return this.orders.getOrder(input);
  }

  async orderRefunds(
    principal: Principal,
    input: Parameters<OrderController["orderRefunds"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    return this.orders.orderRefunds(input);
  }

  async refundTotalsOf(
    principal: Principal,
    input: Parameters<OrderController["refundTotals"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    return this.orders.refundTotals(input);
  }

  async listOrders(
    principal: Principal,
    input: Parameters<OrderController["listOrders"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    // The Unpaid / partially-refunded predicates REQUIRE the recorded refunds (R4): every entry that lists
    // orders (the list, its views, the Unfulfilled scan, exports, bulk, slips) comes through here, so a
    // failed refund read — a named error `Result` (503), any other non-200, or a rejection — is one
    // generic flat 503 with no rows and no cause. Never an empty or zero-id fallback.
    const refundFactsRequired =
      input.paymentStatus === "pending" || input.paymentStatus === "partially_refunded";
    let response: AdminResponse;
    try {
      response = await this.orders.listOrders(input);
    } catch (error) {
      if (!refundFactsRequired) throw error;
      logger.error("order list: required refund facts read rejected", {
        tenantId: input.tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
      return refundFactsUnavailable();
    }
    if (response.status === 200 || !refundFactsRequired) {
      return response.status === 503 ? refundFactsUnavailable() : response;
    }
    return LIST_REFUSALS_PASSED_ON.has(response.status) ? response : refundFactsUnavailable();
  }

  /** Order operations Part 1: Shopify's Archive. The order's lifecycle and version are untouched. */
  async archiveOrders(
    principal: Principal,
    input: Parameters<OrderController["archiveOrders"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:archive");
    if (denied) return denied;
    return this.orders.archiveOrders(input);
  }

  async unarchiveOrders(
    principal: Principal,
    input: Parameters<OrderController["unarchiveOrders"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:archive");
    if (denied) return denied;
    return this.orders.unarchiveOrders(input);
  }

  /**
   * The permission of a bulk action, checked ONCE before any order is touched (spec §1.4): a viewer, or
   * an operator asking for an admin-only action, gets one 403 instead of fifty. Each order's own call is
   * still authorized by its controller. `null` = allowed.
   */
  async authorizeBulkAction(
    principal: Principal,
    input: { readonly action: BulkOrderAction },
  ): Promise<AdminResponse | null> {
    return this.guard.ensure(principal, BULK_ACTION_PERMISSIONS[input.action]);
  }

  /** Each order's annotations (Part 1: the archive timestamp) — part of reading an order, so `orders:read`. */
  async orderAnnotations(
    principal: Principal,
    input: Parameters<OrderController["orderAnnotations"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    return this.orders.orderAnnotations(input);
  }

  /**
   * Wave 3b-1b-2: EVERY fulfilment of each order of a page/chunk, grouped per order and oldest first, in
   * ONE read — what `fulfillmentFactsOf` (the single status/quantity reader of the list, detail, Unfulfilled
   * view, bulk Fulfill, Home and export) folds with the orders' own lines. Authorized as `orders:read`
   * exactly like {@link fulfillmentsOfOrders} (same rationale). The body is a
   * `ReadonlyMap<orderRef, FulfillmentOrder[]>`; an order without a fulfilment is ABSENT.
   */
  async allFulfillmentsOfOrders(
    principal: Principal,
    input: { readonly tenantId: string; readonly orderIds: readonly string[] },
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    return this.fulfillment.getAllByOrders({ tenantId: input.tenantId, orderRefs: input.orderIds });
  }

  /**
   * Wave 3b-1b-2: the lines of many orders in ONE read (Home only has order ids). Part of reading an
   * order, so `orders:read`. The body is a `ReadonlyMap<orderId, OrderLineSummary[]>`.
   */
  async orderLinesOfOrders(
    principal: Principal,
    input: Parameters<OrderController["orderLinesOfOrders"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    return this.orders.orderLinesOfOrders(input);
  }

  /**
   * @deprecated NEWEST-ONLY: loses every older fulfilment of a partially fulfilled order. Kept for old
   * internal callers only — no production reader may use it (a guard test greps for it); readers use
   * {@link allFulfillmentsOfOrders} through `fulfillmentFactsOf`.
   *
   * The fulfillment orders of a page of orders, in ONE read (Plan 3B). Authorized as `orders:read`, not `fulfillment:read`:
   * the status is part of what reading an order shows, and a staff member who may read orders must not
   * see a half-empty list because they lack the separate fulfillment screen's permission. It exposes
   * the fulfillment orders only to the order routes' own mapping, which keeps nothing but the status.
   */
  async fulfillmentsOfOrders(
    principal: Principal,
    input: { readonly tenantId: string; readonly orderIds: readonly string[] },
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    return this.fulfillment.getByOrders({ tenantId: input.tenantId, orderRefs: input.orderIds });
  }

  /**
   * The dashboard's figures for `[from, to)` and for `previous` — by default the equal-length range
   * before it; "this month" names the same days of last month instead (Plan 3D) — in
   * the shop's own time zone and currency (read by the caller, see `TenancyAdminController.getStoreRegion`;
   * Orders holds no Tenancy dependency, which the multi-tenant boot guard forbids). Authorized as
   * `orders:read`. `openOrderIds` is asked for on the current range only, the comparison has no use for it.
   */
  async salesReport(
    principal: Principal,
    input: {
      readonly tenantId: string;
      readonly from: string;
      readonly to: string;
      readonly timezone: string;
      readonly currency: string;
      readonly previous?: { readonly from: string; readonly to: string };
    },
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    const { tenantId, timezone, currency } = input;
    const current = await this.orders.salesSummary({
      tenantId,
      from: input.from,
      to: input.to,
      timezone,
      currency,
      includeOpenOrderIds: true,
    });
    if (current.status !== 200) return current;
    const previous = await this.orders.salesSummary({
      tenantId,
      ...(input.previous ?? previousSalesRange(input.from, input.to)),
      timezone,
      currency,
    });
    if (previous.status !== 200) return previous;
    return {
      status: 200,
      body: { current: current.body, previous: previous.body, currency, timezone },
    };
  }

  /** The payment intent linked to an order (Plan 3B) — only its provider is shown on the order page. Authorized as `orders:read`. */
  async paymentIntentOf(
    principal: Principal,
    input: { readonly tenantId: string; readonly paymentIntentId: string },
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    return this.payments.getPaymentIntent(input);
  }

  /** The payment intents of a page of orders in ONE read (order operations Part 1). `orders:read`, like `paymentIntentOf`. */
  async paymentIntentsOf(
    principal: Principal,
    input: { readonly tenantId: string; readonly paymentIntentIds: readonly string[] },
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    return this.payments.getPaymentIntentsByIds(input);
  }

  /** Order operations Part 2: the staff note. Written as the signed-in principal. */
  async updateOrderNote(
    principal: Principal,
    input: WithoutActor<Parameters<OrderController["updateOrderNote"]>[0]>,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:edit_note");
    if (denied) return denied;
    return this.orders.updateOrderNote({ ...input, actorRef: principal.id });
  }

  async addOrderTags(
    principal: Principal,
    input: WithoutActor<Parameters<OrderController["addOrderTags"]>[0]>,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:tag");
    if (denied) return denied;
    return this.orders.addOrderTags({ ...input, actorRef: principal.id });
  }

  async removeOrderTags(
    principal: Principal,
    input: WithoutActor<Parameters<OrderController["removeOrderTags"]>[0]>,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:tag");
    if (denied) return denied;
    return this.orders.removeOrderTags({ ...input, actorRef: principal.id });
  }

  /** The tag input's suggestions — part of reading orders, so `orders:read`. */
  async suggestOrderTags(
    principal: Principal,
    input: Parameters<OrderController["suggestOrderTags"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    return this.orders.suggestOrderTags(input);
  }

  async addOrderComment(
    principal: Principal,
    input: WithoutActor<Parameters<OrderController["addOrderComment"]>[0]>,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:comment");
    if (denied) return denied;
    return this.orders.addOrderComment({ ...input, actorRef: principal.id });
  }

  /** The use case refuses anyone but the author. */
  async editOrderComment(
    principal: Principal,
    input: WithoutActor<Parameters<OrderController["editOrderComment"]>[0]>,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:comment");
    if (denied) return denied;
    return this.orders.editOrderComment({ ...input, actorRef: principal.id });
  }

  /** The author, or an admin (`comments:moderate`), may delete; the use case enforces which. */
  async deleteOrderComment(
    principal: Principal,
    input: Omit<Parameters<OrderController["deleteOrderComment"]>[0], "actorRef" | "canModerate">,
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:comment");
    if (denied) return denied;
    const canModerate = await this.guard.allows(principal, COMMENT_MODERATION_PERMISSION);
    return this.orders.deleteOrderComment({ ...input, actorRef: principal.id, canModerate });
  }

  /** The order page's timeline lines plus this viewer's moderation flag (for each line's Delete button). */
  async orderTimeline(
    principal: Principal,
    input: Parameters<OrderController["orderTimeline"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    const response = await this.orders.orderTimeline(input);
    if (response.status !== 200) return response;
    const view: OrderTimelineView = {
      entries: (response.body as readonly OrderTimelineEntry[]).map(withoutDeletedText),
      canModerate: await this.guard.allows(principal, COMMENT_MODERATION_PERMISSION),
    };
    return { status: 200, body: view };
  }
}
