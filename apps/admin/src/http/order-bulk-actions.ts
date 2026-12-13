import type { Principal } from "@platform/contracts";
import { createAvailability, remainingRequest } from "@platform/fulfillment";
import {
  derivePaymentStatus,
  isOpenOrder,
  refundTotalsOf,
  type ArchiveOrdersOutput,
  type ChangeOrderTagsOutput,
  type Order,
} from "@platform/orders";
import type { Paginated } from "@platform/types";
import { logger } from "@platform/utils";
import type { WiredAdmin } from "../composition";
import type { AdminResponse } from "../interfaces/admin-response";
import type { BulkOrderAction } from "../interfaces/bulk-order-actions";
import { codCollectionState } from "./cod-collection";
import { fulfillmentFactsOf, linesOfOrder } from "./fulfillment-statuses-of";
import { paymentIntentsOfOrders } from "./order-payment-intents";
import { completedMinorOf, refundTotalsFor } from "./order-refund-facts";

export type BulkSkipReason =
  | "already_archived"
  | "not_archived"
  | "order_not_open"
  | "payment_refunded"
  /** Kept for results/dictionaries of older clients: "nothing left" is now {@link nothing_remaining}. */
  | "fulfillment_already_open"
  /** Wave 3b-1b-2: every ordered unit is already allocated to a fulfilment (shipped or still being prepared). */
  | "nothing_remaining"
  /** Wave 3b-1b-2: earlier legacy fulfilment data cannot be matched to the order's lines — resolve it first. */
  | "fulfillment_unresolved"
  /** Wave 3b-1b-2: the order already has a fulfilment and partial fulfilment is not enabled yet. */
  | "partial_fulfillment_disabled"
  | "payment_not_pending"
  | "payment_already_requested"
  | "not_cash_on_delivery"
  | "already_tagged"
  | "not_tagged";

/** One order's result: ok, skipped (with why) or failed (with the refusing call's message). */
export interface BulkOrderResultDto {
  readonly orderId: string;
  readonly outcome: "ok" | "skipped" | "failed";
  readonly reason?: string;
}

type BulkAdmin = Pick<WiredAdmin, "orders" | "fulfillment" | "payments"> &
  Partial<Pick<WiredAdmin, "partialFulfillmentEnabled">>;

export interface BulkContext {
  readonly admin: BulkAdmin;
  readonly principal: Principal;
  readonly tenantId: string;
  /** Deduped, 1..50. */
  readonly orderIds: readonly string[];
  /** add_tags / remove_tags only: 1..20 tags as typed (the use case normalizes them). */
  readonly tags?: readonly string[];
}

export type BulkOutcome =
  | { readonly ok: true; readonly results: readonly BulkOrderResultDto[] }
  | { readonly ok: false; readonly response: AdminResponse };

export type BulkRunner = (context: BulkContext) => Promise<BulkOutcome>;

const done = (orderId: string): BulkOrderResultDto => ({ orderId, outcome: "ok" });
const skipped = (orderId: string, reason: BulkSkipReason): BulkOrderResultDto => ({
  orderId,
  outcome: "skipped",
  reason,
});
const failed = (orderId: string, reason: string): BulkOrderResultDto => ({
  orderId,
  outcome: "failed",
  reason,
});

const succeeded = (response: AdminResponse) => response.status >= 200 && response.status < 300;

/**
 * The fulfilment refusal codes a bulk Fulfill result carries as its `reason` (the dictionary localizes
 * them): the 409 body's `code`, so a stale positive quantity that loses the race reads as
 * `OVER_FULFILLMENT` instead of a raw English sentence — and is never reported as success.
 */
const FULFILLMENT_RESULT_CODES: ReadonlySet<string> = new Set([
  "OVER_FULFILLMENT",
  "LEGACY_FULFILMENT_AMBIGUOUS",
  "ORDER_NOT_OPEN",
  "PARTIAL_FULFILLMENT_DISABLED",
]);

/** The refusal code of a 409 answer, when it is one of {@link FULFILLMENT_RESULT_CODES}; else `undefined`. */
export function codeOf(response: AdminResponse): string | undefined {
  if (response.status !== 409) return undefined;
  const code = (response.body as { readonly code?: unknown } | null)?.code;
  return typeof code === "string" && FULFILLMENT_RESULT_CODES.has(code) ? code : undefined;
}

/** The refusing call's message (what the merchant reads in the details list), else its status. */
export function reasonOf(response: AdminResponse): string {
  const body = response.body as { readonly message?: unknown } | null;
  return typeof body?.message === "string" ? body.message : `status ${response.status}`;
}

/**
 * One call per order, one after another (each its own transaction); a throw fails that order only —
 * and is logged (message, action, order — never a request body) so it can be found afterwards.
 */
async function perOrder(
  action: BulkOrderAction,
  tenantId: string,
  orderIds: readonly string[],
  run: (orderId: string) => Promise<BulkOrderResultDto>,
): Promise<BulkOrderResultDto[]> {
  const results: BulkOrderResultDto[] = [];
  for (const orderId of orderIds) {
    try {
      results.push(await run(orderId));
    } catch (error) {
      logger.error("bulk order action failed unexpectedly", {
        action,
        orderId,
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
      results.push(failed(orderId, "unexpected_error"));
    }
  }
  return results;
}

/**
 * The selected orders of this shop, in ONE list read; ids it does not have are simply absent. Also each
 * order's recorded refund sum, in ONE more read: every decision below derives the payment status WITH it,
 * and an unreadable money record stops the whole action before any order is touched (503), never zero.
 */
async function loadOrders(context: BulkContext): Promise<
  | {
      readonly ok: true;
      readonly byId: ReadonlyMap<string, Order>;
      readonly refunded: ReadonlyMap<string, number>;
    }
  | { readonly ok: false; readonly response: AdminResponse }
> {
  const response = await context.admin.orders.listOrders(context.principal, {
    tenantId: context.tenantId,
    ids: context.orderIds,
    first: context.orderIds.length,
  });
  if (response.status !== 200) return { ok: false, response };
  const page = response.body as Paginated<Order>;
  const refunds = await refundTotalsFor(
    context.admin,
    context.principal,
    context.tenantId,
    page.items.map((order) => order.id.toString()),
  );
  if (!refunds.ok) return { ok: false, response: refunds.response };
  return {
    ok: true,
    byId: new Map(page.items.map((order) => [order.id.toString(), order])),
    refunded: refunds.byOrder,
  };
}

/** The shared payment status of one loaded order, with its recorded refunds. */
function paymentStatusOf(order: Order, refunded: ReadonlyMap<string, number>) {
  return derivePaymentStatus(
    order.history,
    refundTotalsOf(order, completedMinorOf(refunded, order.id.toString())),
  );
}

function archiveRunner(archive: boolean): BulkRunner {
  return async ({ admin, principal, tenantId, orderIds }) => {
    const input = { tenantId, orderIds, actorRef: principal.id };
    const response = archive
      ? await admin.orders.archiveOrders(principal, input)
      : await admin.orders.unarchiveOrders(principal, input);
    if (response.status !== 200) return { ok: false, response };
    return {
      ok: true,
      results: (response.body as ArchiveOrdersOutput).results.map((result) => {
        if (result.outcome === "changed") return done(result.orderId);
        if (result.outcome === "unchanged") {
          return skipped(result.orderId, archive ? "already_archived" : "not_archived");
        }
        return failed(result.orderId, "not_found");
      }),
    };
  };
}

/**
 * "Add tags" / "Remove tags" (spec §2.3): one batch call to the same use case the Tags card uses — a
 * tag change per order, one transaction, one activity line per changed order. An order that would
 * pass 250 tags fails alone; the others are tagged — also when it is the only order selected, which
 * is why the call asks for per-order outcomes instead of the single-order 422.
 */
function tagsRunner(add: boolean): BulkRunner {
  return async ({ admin, principal, tenantId, orderIds, tags }) => {
    const input = { tenantId, orderIds, tags: tags ?? [], perOrderOutcomes: true };
    const response = add
      ? await admin.orders.addOrderTags(principal, input)
      : await admin.orders.removeOrderTags(principal, input);
    if (response.status !== 200) return { ok: false, response };
    return {
      ok: true,
      results: (response.body as ChangeOrderTagsOutput).results.map((result) => {
        if (result.outcome === "changed") return done(result.orderId);
        if (result.outcome === "unchanged") {
          return skipped(result.orderId, add ? "already_tagged" : "not_tagged");
        }
        if (result.outcome === "too_many_tags") return failed(result.orderId, "too_many_tags");
        return failed(result.orderId, "not_found");
      }),
    };
  };
}

/**
 * "Fulfill items": opens a fulfilment for what is STILL LEFT to allocate on each order (wave 3b-1b-2) —
 * the positive `remainingToAllocate` of every canonical line, from the SAME all-fulfilments facts the list
 * and the Unfulfilled view use. It delegates to the same locked `CreateFulfillment` as the order page, so
 * a stale remaining that loses the race is an explicit conflict (`failed OVER_FULFILLMENT`), never a
 * success and never a whole-order fallback. 2 shipped of 5 creates exactly 3; 2 allocated of 5 creates
 * exactly 3; 5 allocated is skipped (`nothing_remaining`).
 */
const fulfillRunner: BulkRunner = async (context) => {
  const loaded = await loadOrders(context);
  if (!loaded.ok) return loaded;
  const facts = await fulfillmentFactsOf(
    context.admin,
    context.principal,
    context.tenantId,
    [...loaded.byId.values()].map(linesOfOrder),
  );
  if (!facts.ok) return { ok: false, response: facts.response };
  const results = await perOrder("fulfill", context.tenantId, context.orderIds, async (orderId) => {
    const order = loaded.byId.get(orderId);
    if (order === undefined) return failed(orderId, "not_found");
    if (!isOpenOrder(order.history)) return skipped(orderId, "order_not_open");
    // A fully refunded order (a legacy refunded event, or recorded refunds covering the total — the order
    // route no longer ends the lifecycle) is still "open" by history; the order page offers no Fulfill
    // items for it either.
    if (paymentStatusOf(order, loaded.refunded) === "refunded") {
      return skipped(orderId, "payment_refunded");
    }
    const orderFacts = facts.byOrder.get(orderId);
    if (orderFacts === undefined) return failed(orderId, "unexpected_error");
    const available = createAvailability(orderFacts.quantities, {
      orderOpen: true,
      partialEnabled: context.admin.partialFulfillmentEnabled === true,
    });
    if (!available.allowed) {
      if (available.reason === "LEGACY_FULFILMENT_AMBIGUOUS") {
        return skipped(orderId, "fulfillment_unresolved");
      }
      if (available.reason === "PARTIAL_FULFILLMENT_DISABLED") {
        return skipped(orderId, "partial_fulfillment_disabled");
      }
      return skipped(
        orderId,
        available.reason === "ORDER_NOT_OPEN" ? "order_not_open" : "nothing_remaining",
      );
    }
    const remaining = remainingRequest(orderFacts.quantities);
    if (remaining.length === 0) return skipped(orderId, "nothing_remaining");
    const response = await context.admin.fulfillment.create(context.principal, {
      tenantId: context.tenantId,
      orderRef: orderId,
      items: remaining.map((line) => ({
        productRef: line.productRef,
        quantity: line.quantity,
        orderItemRef: line.orderItemRef,
        ...(line.variantRef === null ? {} : { variantRef: line.variantRef }),
      })),
    });
    return succeeded(response)
      ? done(orderId)
      : failed(orderId, codeOf(response) ?? reasonOf(response));
  });
  return { ok: true, results };
};

/**
 * "Capture payments": `requestPaymentCapture`, the order page's call. It only acts on an order with no
 * linked payment — checkout orders (cash on delivery, card) link theirs at checkout, where the call
 * would silently do nothing — so those are skipped as `payment_already_requested`.
 */
const capturePaymentsRunner: BulkRunner = async (context) => {
  const loaded = await loadOrders(context);
  if (!loaded.ok) return loaded;
  const results = await perOrder(
    "capture_payments",
    context.tenantId,
    context.orderIds,
    async (orderId) => {
      const order = loaded.byId.get(orderId);
      if (order === undefined) return failed(orderId, "not_found");
      if (!isOpenOrder(order.history)) return skipped(orderId, "order_not_open");
      if (paymentStatusOf(order, loaded.refunded) !== "pending")
        return skipped(orderId, "payment_not_pending");
      if (order.paymentRef !== undefined) return skipped(orderId, "payment_already_requested");
      const response = await context.admin.orders.requestPaymentCapture(context.principal, {
        tenantId: context.tenantId,
        orderId,
      });
      return succeeded(response) ? done(orderId) : failed(orderId, reasonOf(response));
    },
  );
  return { ok: true, results };
};

/**
 * "Mark cash as received": `ConfirmCodCollection` for each pending cash-on-delivery payment of THESE
 * orders, with the amount read from the intent server-side — exactly what `confirmCodCollectionAction`
 * does for one order. Eligibility is `codCollectionState` — the same rule as the printed COD amount.
 */
const markCodCollectedRunner: BulkRunner = async (context) => {
  const loaded = await loadOrders(context);
  if (!loaded.ok) return loaded;
  const intents = await paymentIntentsOfOrders(context.admin, context.principal, context.tenantId, [
    ...loaded.byId.values(),
  ]);
  if (!intents.ok) return intents;
  const results = await perOrder(
    "mark_cod_collected",
    context.tenantId,
    context.orderIds,
    async (orderId) => {
      const order = loaded.byId.get(orderId);
      if (order === undefined) return failed(orderId, "not_found");
      if (paymentStatusOf(order, loaded.refunded) !== "pending")
        return skipped(orderId, "payment_not_pending");
      const intent =
        order.paymentRef === undefined ? undefined : intents.byId.get(order.paymentRef);
      if (
        intent === undefined ||
        !codCollectionState(order, intent, completedMinorOf(loaded.refunded, orderId))
          .canMarkCollected
      ) {
        return skipped(orderId, "not_cash_on_delivery");
      }
      const response = await context.admin.payments.confirmCodCollection(context.principal, {
        tenantId: context.tenantId,
        paymentIntentId: intent.id,
        collectedAmountMinor: intent.amountMinor,
        currency: intent.currency,
      });
      return succeeded(response) ? done(orderId) : failed(orderId, reasonOf(response));
    },
  );
  return { ok: true, results };
};

/** Each bulk action's runner. */
export const BULK_RUNNERS: Readonly<Record<BulkOrderAction, BulkRunner>> = {
  archive: archiveRunner(true),
  unarchive: archiveRunner(false),
  fulfill: fulfillRunner,
  capture_payments: capturePaymentsRunner,
  mark_cod_collected: markCodCollectedRunner,
  add_tags: tagsRunner(true),
  remove_tags: tagsRunner(false),
};
