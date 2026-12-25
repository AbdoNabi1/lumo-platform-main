import type { Clock, Principal } from "@platform/contracts";
import { withTransactionRetry, type TenantUnitOfWork } from "@platform/inventory";
import {
  sameRefundRequest,
  type OrderController,
  type OrderRefundRequest,
  type OrderRefundRequestRepository,
  type StaffDirectoryPort,
} from "@platform/orders";
import { logger } from "@platform/utils";
import type {
  NewRefundRequest,
  OrderRefundRequests,
  RefundableLine,
  RefundableOrder,
} from "../infrastructure/cross-context/order-refund-requests";
import type { OrderRefundSettlement } from "../infrastructure/cross-context/order-refund-settlement";
import type { WarehouseNameReader } from "../infrastructure/cross-context/warehouse-names";
import type { AdminGuard } from "./admin-guard";
import type { AdminResponse } from "./admin-response";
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
  refundNotRecorded,
  type IntentForRefund,
  type OrderForRefund,
  type OrderMoney,
  type RefundPayments,
  type UnconfirmedRefund,
} from "./order-refund-money";
import { refundFactsUnavailable } from "./refund-facts-unavailable";

const TRANSACTION_ATTEMPTS = 3;

export interface OrderRefundPageAdminControllerDeps {
  readonly orders: OrderController;
  readonly payments: RefundPayments;
  readonly requests: Pick<OrderRefundRequests, "read" | "reserve">;
  readonly settlement: Pick<OrderRefundSettlement, "settle" | "reconcile">;
  readonly stored: Pick<OrderRefundRequestRepository, "findById" | "listByOrder">;
  readonly staff: StaffDirectoryPort;
  readonly warehouseNames: WarehouseNameReader;
  readonly tenantUnitOfWork: TenantUnitOfWork;
  readonly guard: AdminGuard;
  readonly clock: Clock;
}

/** What staff chose on the refund page. */
export interface RefundPageInput {
  readonly tenantId: string;
  readonly orderId: string;
  readonly attemptId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly shippingMinor: number;
  readonly lines: NewRefundRequest["lines"];
  readonly reason: string | null;
  readonly notifyCustomer: boolean;
}

/** What `context` answers; the HTTP layer turns it into the page's DTO. */
export interface RefundPageFacts extends RefundableOrder {
  readonly money: OrderMoney;
  /** Absent: the order has no linked payment, so there is nothing this page can return. */
  readonly intent?: IntentForRefund;
  readonly refundableMinor: number;
}

/** What `requestsOf` answers. A person whose name cannot be read is `null`. */
export interface OrderRefundRequestsView {
  readonly requests: readonly OrderRefundRequest[];
  readonly staffNames: ReadonlyMap<string, string | null>;
  /** Of the places refunded units went back to; one that cannot be read is `null` or absent. */
  readonly warehouseNames: ReadonlyMap<string, string | null>;
}

const refusal = (code: string, message: string, facts: object = {}): AdminResponse => ({
  status: 409,
  body: { code, message, ...facts },
});

const ATTEMPT_MISMATCH = refusal(
  "REFUND_ATTEMPT_MISMATCH",
  "This refund was already submitted with other details. Refresh the page and start again.",
);

/** Only what changes the page's fields; the rest of the page is still true. */
const limitOf = (line: RefundableLine) => ({
  orderItemId: line.orderItemId,
  unfulfilled: line.unfulfilled,
  fulfilled: line.fulfilled,
});

const restockOf = ({ orderItemId, restock }: RefundableLine) =>
  restock === undefined ? [] : [{ orderItemId, restock }];

/**
 * Wave 3b-2b, Shopify's refund page: staff choose units, shipping, an amount, a reason and whether to tell the
 * customer. The choice is stored under the order lock BEFORE any money moves and holds the units; the money then
 * goes through Payments exactly as in 3b-2a (one send, 202 is not a success), with no lock held during the call.
 */
export class OrderRefundPageAdminController {
  constructor(private readonly deps: OrderRefundPageAdminControllerDeps) {}

  now(): Date {
    return this.deps.clock.now();
  }

  async context(
    principal: Principal,
    input: { readonly tenantId: string; readonly orderId: string },
  ): Promise<AdminResponse> {
    const denied = await this.deps.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    const { tenantId } = input;
    const now = this.deps.clock.now();
    const read = await readOrderMoney(this.deps.orders, input);
    if ("refusal" in read) return read.refusal;
    const { money } = read;
    const orderId = money.order.id.toString();
    let intent: IntentForRefund | undefined;
    if (money.order.paymentRef !== undefined) {
      const found = await readIntentOf(this.deps.payments, {
        tenantId,
        orderId,
        paymentRef: money.order.paymentRef,
      });
      if ("refusal" in found) return refundFactsUnavailable();
      intent = found.intent;
    }
    const gate = intent === undefined ? undefined : newRefundBalance(money, intent, now);
    let facts: RefundableOrder | null;
    try {
      facts = await this.inTransaction(tenantId, async (tx) => {
        // An older refund that never left would otherwise keep its units off the page.
        if (intent !== undefined) {
          const { refunds } = intent;
          await this.deps.settlement.reconcile({ tenantId, orderId, refunds, now }, tx);
        }
        return this.deps.requests.read(tenantId, orderId, tx);
      });
    } catch (error) {
      return this.unavailable("reading what can be refunded failed", tenantId, orderId, error);
    }
    if (facts === null) return refundFactsUnavailable();
    const body: RefundPageFacts = {
      ...facts,
      money,
      ...(intent === undefined ? {} : { intent }),
      refundableMinor: gate !== undefined && "balanceMinor" in gate ? gate.balanceMinor : 0,
    };
    return { status: 200, body };
  }

  /** Everything staff chose on this order's refunds, whatever became of it, for the order page. */
  async requestsOf(
    principal: Principal,
    { tenantId, orderId }: { readonly tenantId: string; readonly orderId: string },
  ): Promise<AdminResponse> {
    const denied = await this.deps.guard.ensure(principal, "orders:read");
    if (denied) return denied;
    let requests: readonly OrderRefundRequest[];
    try {
      requests = await this.deps.stored.listByOrder(orderId, tenantId);
    } catch (error) {
      return this.unavailable(
        "reading the order's refund requests failed",
        tenantId,
        orderId,
        error,
      );
    }
    const actors = [...new Set(requests.map((request) => request.actorId))];
    const names = await Promise.all(actors.map((actorId) => this.staffName(actorId, tenantId)));
    const body: OrderRefundRequestsView = {
      requests,
      staffNames: new Map(actors.map((actorId, index) => [actorId, names[index] ?? null])),
      warehouseNames: await this.warehouseNamesOf(tenantId, requests),
    };
    return { status: 200, body };
  }

  private async warehouseNamesOf(
    tenantId: string,
    requests: readonly OrderRefundRequest[],
  ): Promise<ReadonlyMap<string, string | null>> {
    const ids = requests.flatMap((request) =>
      request.lines.flatMap(({ restock }) => (restock === undefined ? [] : [restock.warehouseId])),
    );
    if (ids.length === 0) return new Map();
    try {
      return await this.deps.tenantUnitOfWork.run(tenantId, (tx) =>
        this.deps.warehouseNames.namesOf(tenantId, [...new Set(ids)], tx),
      );
    } catch (error) {
      logger.warn("warehouse name lookup failed; the refund shows no place", {
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
      return new Map();
    }
  }

  private async staffName(actorId: string, tenantId: string): Promise<string | null> {
    try {
      const name = (await this.deps.staff.displayNameOf(actorId, tenantId))?.trim() ?? "";
      return name === "" ? null : name;
    } catch (error) {
      logger.warn("staff name lookup failed; the refund shows Staff", {
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  }

  /**
   * An unconfirmed refund was just settled or found out (`answer` is what Payments said): the order is told now, so that
   * the page read next already shows it. Never fails: the money is decided, and the worker does the same from its event.
   */
  async tellOrder(tenantId: string, paymentIntentId: string, answer: AdminResponse): Promise<void> {
    if (answer.status !== 200) return;
    const { refundId, state } = answer.body as {
      readonly refundId?: string;
      readonly state?: string;
    };
    if (state !== "completed" && state !== "refused") return;
    try {
      const read = await this.deps.payments.getPaymentIntent({ tenantId, paymentIntentId });
      if (read.status !== 200) return;
      const { orderRef: orderId, refunds } = read.body as IntentForRefund;
      const refund = refunds.find((one) => one.id.toString() === refundId);
      if (refund === undefined) return;
      const { idempotencyKey: refundKey } = refund;
      if (refundKey !== undefined) {
        await this.close(tenantId, { orderId, refundKey }, state === "completed" ? "done" : "void");
      }
      if (state !== "completed" || refund.status !== "completed") return;
      const found = await this.deps.orders.getOrder({ tenantId, orderId });
      if (found.status !== 200) return;
      const order = found.body as OrderForRefund;
      if (order.paymentRef !== paymentIntentId) return;
      await recordCompletedRefund(this.deps.orders, { tenantId, orderId }, order, refund);
    } catch (error) {
      logger.warn("order refund: telling the order failed, the worker will do it", {
        tenantId,
        paymentIntentId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async refund(principal: Principal, input: RefundPageInput): Promise<AdminResponse> {
    const denied = await this.deps.guard.ensure(principal, "orders:refund");
    if (denied) return denied;
    return this.refundAs(principal.id, input);
  }

  private async refundAs(actorId: string, input: RefundPageInput): Promise<AdminResponse> {
    const { tenantId } = input;
    const now = this.deps.clock.now();
    const read = await readOrderMoney(this.deps.orders, input);
    if ("refusal" in read) return read.refusal;
    const { money } = read;
    const { paymentRef } = money.order;
    if (paymentRef === undefined) return notRefundable("This order has no payment to refund");
    const orderId = money.order.id.toString();
    const found = await readIntentOf(this.deps.payments, { tenantId, orderId, paymentRef });
    if ("refusal" in found) return found.refusal;
    const { intent } = found;

    const id = input.attemptId.toLowerCase();
    const refundKey = `${orderRefundKeyBase(orderId)}:${id}`;
    const wanted: NewRefundRequest = {
      id,
      orderId,
      refundKey,
      amountMinor: input.amountMinor,
      shippingMinor: input.shippingMinor,
      currency: input.currency,
      reason: input.reason,
      notifyCustomer: input.notifyCustomer,
      actorId,
      createdAt: now,
      lines: input.lines,
    };
    let known: OrderRefundRequest | null;
    try {
      known = await this.deps.stored.findById(id, tenantId);
    } catch (error) {
      return this.unavailable("reading the attempt failed", tenantId, orderId, error);
    }
    if (known !== null) {
      return sameContent(known, wanted)
        ? this.resume(tenantId, known, money, paymentRef, intent)
        : ATTEMPT_MISMATCH;
    }
    // The same attempt already refunded through the older route, which returns the whole balance.
    if (intent.refunds.some((refund) => refund.idempotencyKey === refundKey)) {
      return ATTEMPT_MISMATCH;
    }

    const gate = newRefundBalance(money, intent, now);
    if ("refusal" in gate) return gate.refusal;
    if (input.currency !== intent.amount.currency) {
      return notRefundable("The refund is not in the payment's currency");
    }
    let outcome: Awaited<ReturnType<OrderRefundRequests["reserve"]>>;
    try {
      outcome = await this.inTransaction(tenantId, (tx) =>
        this.deps.requests.reserve(
          {
            tenantId,
            request: wanted,
            refundableMinor: gate.balanceMinor,
            refunds: intent.refunds,
            now,
          },
          tx,
        ),
      );
    } catch (error) {
      return this.unavailable("storing the refund failed", tenantId, orderId, error);
    }
    if (outcome.reserved) return this.send(tenantId, outcome.request, money, paymentRef);
    switch (outcome.reason) {
      case "order_not_found":
        return refundFactsUnavailable();
      case "attempt_exists":
        // A second press stored it between our read and the lock: answer from what it stored.
        return this.refundAs(actorId, input);
      case "quantities_changed":
        return refusal(
          "REFUND_QUANTITIES_CHANGED",
          "Some of these items can no longer be refunded. Check the quantities and try again.",
          { lines: outcome.lines.map(limitOf) },
        );
      case "restock_unavailable":
        return refusal(
          "REFUND_RESTOCK_UNAVAILABLE",
          "Some of these items cannot go back in stock there. Check where they go, or turn restocking off.",
          { lines: outcome.lines.flatMap(restockOf) },
        );
      case "amount_too_high":
        return refusal(
          "REFUND_AMOUNT_TOO_HIGH",
          "The amount is more than what is left to refund on this order.",
          { refundableMinor: outcome.refundableMinor },
        );
      case "shipping_too_high":
        return refusal(
          "REFUND_SHIPPING_TOO_HIGH",
          "The shipping refund is more than what is left of the shipping that was paid.",
          { shippingMinor: outcome.shippingMinor },
        );
    }
  }

  /**
   * Sends the refund a cancellation stored, or answers what became of it. The caller has authorized it. Safe to repeat:
   * it is the refund page's own attempt, by its id.
   */
  async sendStored(tenantId: string, requestId: string): Promise<AdminResponse> {
    let request: OrderRefundRequest | null;
    try {
      request = await this.deps.stored.findById(requestId, tenantId);
    } catch (error) {
      return this.unavailable("reading the stored refund failed", tenantId, requestId, error);
    }
    if (request === null) return refundFactsUnavailable();
    const { orderId } = request;
    const read = await readOrderMoney(this.deps.orders, { tenantId, orderId });
    if ("refusal" in read) return read.refusal;
    const { paymentRef } = read.money.order;
    if (paymentRef === undefined) return notRefundable("This order has no payment to refund");
    const found = await readIntentOf(this.deps.payments, { tenantId, orderId, paymentRef });
    if ("refusal" in found) return found.refusal;
    return this.resume(tenantId, request, read.money, paymentRef, found.intent);
  }

  /** The same attempt again: answers from what became of it; sends only what was certainly never sent. */
  private async resume(
    tenantId: string,
    request: OrderRefundRequest,
    money: OrderMoney,
    paymentRef: string,
    intent: IntentForRefund,
  ): Promise<AdminResponse> {
    const { orderId, refundKey } = request;
    const refund = intent.refunds.find((one) => one.idempotencyKey === refundKey);
    if (refund?.status === "completed") {
      await this.close(tenantId, request, "done");
      return recordCompletedRefund(this.deps.orders, { tenantId, orderId }, money.order, refund);
    }
    if (refund?.status === "failed") {
      await this.close(tenantId, request, "void");
      return REFUND_REFUSED;
    }
    // Closed as unpaid: its units were given back, so it must never pay now.
    if (request.state === "void") return REFUND_REFUSED;
    if (request.state === "done") return refundNotRecorded();
    return this.send(tenantId, request, money, paymentRef);
  }

  private async send(
    tenantId: string,
    request: OrderRefundRequest,
    money: OrderMoney,
    paymentRef: string,
  ): Promise<AdminResponse> {
    const { orders, payments } = this.deps;
    const { orderId, refundKey, amountMinor, currency } = request;
    let answer: AdminResponse;
    try {
      answer = await payments.refundLifecycle({
        tenantId,
        paymentIntentId: paymentRef,
        amountMinor,
        currency,
        idempotencyKey: refundKey,
      });
    } catch {
      // It may have been sent: the request stays open and keeps its units until Payments knows.
      return PAYMENT_UNAVAILABLE;
    }
    if (answer.status === 202) {
      const { refundId } = answer.body as UnconfirmedRefund;
      return { status: 202, body: { state: "unconfirmed", refundId, amountMinor, currency } };
    }
    if (answer.status !== 200) {
      await this.closeIfUnpaid(tenantId, request, paymentRef);
      return answer;
    }
    await this.close(tenantId, request, "done");
    return finishPaidRefund(
      orders,
      payments,
      { tenantId, orderId },
      money.order,
      paymentRef,
      answer,
    );
  }

  /** Payments refused. The units go back only when its own record shows this refund was not paid. */
  private async closeIfUnpaid(
    tenantId: string,
    request: OrderRefundRequest,
    paymentRef: string,
  ): Promise<void> {
    const { orderId, refundKey } = request;
    const found = await readIntentOf(this.deps.payments, { tenantId, orderId, paymentRef });
    if ("refusal" in found) return;
    const refund = found.intent.refunds.find((one) => one.idempotencyKey === refundKey);
    if (refund === undefined || refund.status === "failed") {
      await this.close(tenantId, request, "void");
    }
  }

  /** Never fails the answer: the money is already decided, and the worker closes the request from its event. */
  private async close(
    tenantId: string,
    { orderId, refundKey }: Pick<OrderRefundRequest, "orderId" | "refundKey">,
    to: "done" | "void",
  ): Promise<void> {
    const at = this.deps.clock.now();
    try {
      await this.inTransaction(tenantId, (tx) =>
        this.deps.settlement.settle({ tenantId, orderId, refundKey, to, at }, tx),
      );
    } catch (error) {
      logger.error("order refund: closing the request failed, the worker will do it", {
        tenantId,
        orderId,
        to,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private inTransaction<T>(tenantId: string, work: (tx: unknown) => Promise<T>): Promise<T> {
    return withTransactionRetry(TRANSACTION_ATTEMPTS, () =>
      this.deps.tenantUnitOfWork.run(tenantId, work),
    );
  }

  private unavailable(
    what: string,
    tenantId: string,
    orderId: string,
    error: unknown,
  ): AdminResponse {
    logger.error(`order refund: ${what}`, {
      tenantId,
      orderId,
      error: error instanceof Error ? error.message : String(error),
    });
    return refundFactsUnavailable();
  }
}

function sameContent(stored: OrderRefundRequest, wanted: NewRefundRequest): boolean {
  return sameRefundRequest(stored, {
    ...wanted,
    state: "open",
    settledAt: null,
    lines: wanted.lines.map(({ restockItemId, ...line }) => ({
      ...line,
      amountMinor: 0,
      // Only the place staff chose is compared.
      ...(restockItemId === undefined
        ? {}
        : { restock: { itemId: restockItemId, warehouseId: "", quantity: null } }),
    })),
  });
}
