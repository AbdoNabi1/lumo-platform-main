import type { Principal } from "@platform/contracts";
import type { FulfillmentController } from "@platform/fulfillment";
import {
  type OrderController,
  type OrderTimelineEntry,
  previousSalesRange,
  RefundPolicy,
} from "@platform/orders";
import type { PaymentController } from "@platform/payments";
import type { AdminGuard } from "./admin-guard";
import type { AdminResponse } from "./admin-response";
import { BULK_ACTION_PERMISSIONS, type BulkOrderAction } from "./bulk-order-actions";

export interface OrdersAdminControllerDeps {
  readonly orders: OrderController;
  /**
   * Plan 3B: the two read-only facts an order screen derives its Shopify-style statuses from. Both are
   * reached under `orders:read` — see {@link OrdersAdminController.fulfillmentsOfOrders}.
   */
  readonly fulfillment: Pick<FulfillmentController, "getByOrders">;
  readonly payments: Pick<
    PaymentController,
    "getPaymentIntent" | "refundLifecycle" | "getPaymentIntentsByIds"
  >;
  readonly guard: AdminGuard;
}

const refundPolicy = new RefundPolicy();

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

/** What the refund needs from the entities the two contexts answer with; anything else is not read. */
interface OrderForRefund {
  readonly status: string;
  readonly paymentRef?: string;
}
interface IntentForRefund {
  readonly status: { readonly value: string };
  readonly amount: { readonly amountMinor: number; readonly currency: string };
}

function conflict(message: string): AdminResponse {
  return { status: 409, body: { message } };
}

/**
 * "Refund" on the order page (G-127), Shopify's model: the money moves through Payments, and only a
 * refund that succeeded is recorded on the order.
 *
 *  1. An order the policy refuses (or a legacy `paid` order, which never had a linked payment) goes
 *     straight to Orders' own refund, which answers with its standard refusal / records the status.
 *  2. Otherwise the order's linked payment intent must be `captured`. The amount is read HERE, from
 *     the intent — the request carries none — and the whole amount is refunded. Card intents go to
 *     the provider, cash on delivery is recorded as returned outside the platform: that choice is
 *     Payments' (`RefundPaymentLifecycle`), by the provider's declared capabilities.
 *  3. The idempotency key is the order's, so a retry — a double click, or a retry after the order
 *     refund failed to save — never refunds the money twice; an intent that is already `refunded` is
 *     not refunded again and the order refund is simply recorded.
 *  4. Only after Payments answered 200 is the order refund recorded. If Payments refuses or throws,
 *     nothing on the order changes. A provider failure answers 502 with no provider text.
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
  input: Parameters<OrderController["refund"]>[0],
): Promise<AdminResponse> {
  const found = await orders.getOrder({ tenantId: input.tenantId, orderId: input.orderId });
  if (found.status !== 200) return found;
  const order = found.body as OrderForRefund;

  if (!refundPolicy.canRefund(order.status as Parameters<RefundPolicy["canRefund"]>[0])) {
    return orders.refund(input);
  }
  if (order.paymentRef === undefined) {
    if (order.status === "paid") return orders.refund(input);
    return conflict("This order has no payment to refund");
  }

  const read = await payments.getPaymentIntent({
    tenantId: input.tenantId,
    paymentIntentId: order.paymentRef,
  });
  if (read.status !== 200) return conflict("The order's payment could not be found");
  const intent = read.body as IntentForRefund;

  if (intent.status.value !== "refunded") {
    if (intent.status.value !== "captured") {
      return conflict("The order's payment has not been captured, so there is nothing to refund");
    }
    let refunded: AdminResponse;
    try {
      refunded = await payments.refundLifecycle({
        tenantId: input.tenantId,
        paymentIntentId: order.paymentRef,
        amountMinor: intent.amount.amountMinor,
        currency: intent.amount.currency,
        idempotencyKey: `${input.orderId}:order-refund`,
      });
    } catch {
      return { status: 502, body: { message: "The refund could not be completed" } };
    }
    if (refunded.status !== 200) return refunded;
  }
  return orders.refund(input);
}

/**
 * Wires the frozen **Orders** admin screen to the Orders context. Pure delegation — the screen's
 * `refund` action maps to `RefundOrder`, plus place/markPaid. Every action authorizes the acting
 * principal first (RBAC seam, ADR-0007; permissive until real RBAC lands). (Fulfillment + returns
 * are later growth-module concerns, not built.)
 */
export class OrdersAdminController {
  private readonly orders: OrderController;
  private readonly fulfillment: Pick<FulfillmentController, "getByOrders">;
  private readonly payments: Pick<
    PaymentController,
    "getPaymentIntent" | "refundLifecycle" | "getPaymentIntentsByIds"
  >;
  private readonly guard: AdminGuard;

  constructor(deps: OrdersAdminControllerDeps) {
    this.orders = deps.orders;
    this.fulfillment = deps.fulfillment;
    this.payments = deps.payments;
    this.guard = deps.guard;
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

  async refundOrder(
    principal: Principal,
    input: Parameters<OrderController["refund"]>[0],
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:refund");
    if (denied) return denied;
    return refundOrderThroughPayments(this.orders, this.payments, input);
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
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:advance");
    if (denied) return denied;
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
  ): Promise<AdminResponse> {
    const denied = await this.guard.ensure(principal, "orders:request_fulfillment");
    if (denied) return denied;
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
    return this.orders.listOrders(input);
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
   * The fulfillment orders of a page of orders, in ONE read (Plan 3B) — what the orders list and the
   * order page derive `fulfillmentStatus` from. Authorized as `orders:read`, not `fulfillment:read`:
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
