import type { Clock, Principal } from "@platform/contracts";
import { withTransactionRetry, type TenantUnitOfWork } from "@platform/inventory";
import type {
  CancelReason,
  NotificationPort,
  OrderCancellation,
  OrderCancellationRepository,
  OrderController,
  OrderRefundRequestRepository,
  PaymentVoidPort,
  StaffDirectoryPort,
  Order,
} from "@platform/orders";
import { logger } from "@platform/utils";
import type {
  CancelBlock,
  CancelOrderInput,
  CancelOrderOutcome,
  OrderCancellations,
} from "../infrastructure/cross-context/order-cancellation";
import type { AdminGuard } from "./admin-guard";
import type { AdminResponse } from "./admin-response";
import {
  newRefundBalance,
  notRefundable,
  orderRefundKeyBase,
  readIntentOf,
  readOrderMoney,
  type IntentForRefund,
  type OrderForRefund,
  type OrderMoney,
  type RefundPayments,
} from "./order-refund-money";
import type { OrderRefundPageAdminController } from "./order-refund-page.admin-controller";
import { refundFactsUnavailable } from "./refund-facts-unavailable";

const TRANSACTION_ATTEMPTS = 3;

/** What to do with the money of a cancelled order. `none`: staff were told that none was received. */
export const CANCEL_REFUND_CHOICES = ["now", "later", "none"] as const;
export type CancelRefundChoice = (typeof CANCEL_REFUND_CHOICES)[number];

export interface CancelOrderPageInput {
  readonly tenantId: string;
  readonly orderId: string;
  readonly attemptId: string;
  readonly reason: CancelReason;
  readonly note: string | null;
  readonly notifyCustomer: boolean;
  readonly refund: CancelRefundChoice;
  /** With `now`: the sum staff were shown. */
  readonly expectedRefundMinor?: number | undefined;
}

/** What became of the money. `later`: some is still owed. `unconfirmed`: it may or may not have been paid. */
export interface CancelledOrderRefund {
  readonly state: "none" | "later" | "refunded" | "unconfirmed" | "refused";
  readonly amountMinor?: number;
  readonly currency?: string;
}

/** What the order page is told about cancelling. For staff only: the reason and the note never reach the customer. */
export interface OrderCancelView {
  readonly cancel: {
    readonly allowed: boolean;
    readonly blockedBy?: CancelBlock;
    readonly paid: boolean;
    readonly shippedUnpaid: boolean;
  };
  /** Absent: not cancelled, or cancelled another way. */
  readonly cancellation?: {
    readonly reason: CancelReason;
    readonly note: string | null;
    /** `null`: the person can no longer be named. */
    readonly staffName: string | null;
    readonly notifyCustomer: boolean;
    readonly at: string;
  };
}

export interface OrderCancelAdminControllerDeps {
  readonly orders: OrderController;
  readonly payments: RefundPayments;
  readonly cancellations: Pick<OrderCancellations, "cancel" | "verdict">;
  readonly stored: Pick<OrderCancellationRepository, "findByOrder">;
  readonly refundRequests: Pick<OrderRefundRequestRepository, "findById">;
  readonly refundPage: Pick<OrderRefundPageAdminController, "sendStored">;
  readonly notifications: NotificationPort;
  readonly paymentVoid: PaymentVoidPort;
  readonly staff: StaffDirectoryPort;
  readonly tenantUnitOfWork: TenantUnitOfWork;
  readonly guard: AdminGuard;
  readonly clock: Clock;
}

const refusal = (code: string, message: string, facts: object = {}): AdminResponse => ({
  status: 409,
  body: { code, message, ...facts },
});

const ALREADY_CANCELLED = refusal("ORDER_ALREADY_CANCELLED", "This order is already cancelled.");

const BLOCKED: Readonly<Record<CancelBlock, AdminResponse>> = {
  closed: refusal("ORDER_NOT_CANCELLABLE", "This order can no longer be cancelled."),
  shipped: refusal(
    "ORDER_ALREADY_SHIPPED",
    "Part of this paid order has shipped. Create a return or a refund instead.",
  ),
  label: refusal(
    "CARRIER_LABEL_ACTIVE",
    "A shipping label exists for this order, or is being made. Cancel the shipment first.",
  ),
};

const moneyChanged = (refundableMinor: number): AdminResponse =>
  refusal("REFUND_AMOUNT_CHANGED", "The money on this order changed. Check it and try again.", {
    refundableMinor,
  });

/**
 * Wave 3b-3, Shopify's "Cancel order". The order is cancelled FIRST, in one transaction, and only then is its money
 * sent back, through the refund page's own attempt: the other way round could return the money for goods that still
 * ship. A refund that fails or is not confirmed leaves the order cancelled and says what is owed.
 */
export class OrderCancelAdminController {
  constructor(private readonly deps: OrderCancelAdminControllerDeps) {}

  /** For an order the caller was already allowed to read. A failed read offers no cancellation; it never fails the page. */
  async viewOf(tenantId: string, order: Order): Promise<OrderCancelView> {
    const orderId = order.id.toString();
    try {
      const { row, verdict } = await this.deps.tenantUnitOfWork.run(tenantId, async (tx) => ({
        row: await this.deps.stored.findByOrder(orderId, tenantId, tx),
        verdict: await this.deps.cancellations.verdict(tenantId, order, tx),
      }));
      const { blockedBy, paid, shippedUnpaid } = verdict;
      return {
        cancel: {
          allowed: blockedBy === null,
          ...(blockedBy === null ? {} : { blockedBy }),
          paid,
          shippedUnpaid,
        },
        ...(row === null
          ? {}
          : {
              cancellation: {
                reason: row.reason,
                note: row.note,
                staffName: await this.staffName(row.actorId, tenantId),
                notifyCustomer: row.notifyCustomer,
                at: row.createdAt.toISOString(),
              },
            }),
      };
    } catch (error) {
      logger.error("order cancel: reading what the page shows failed", {
        tenantId,
        orderId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { cancel: { allowed: false, paid: false, shippedUnpaid: false } };
    }
  }

  private async staffName(actorId: string, tenantId: string): Promise<string | null> {
    try {
      const name = (await this.deps.staff.displayNameOf(actorId, tenantId))?.trim() ?? "";
      return name === "" ? null : name;
    } catch {
      return null;
    }
  }

  async cancel(principal: Principal, input: CancelOrderPageInput): Promise<AdminResponse> {
    const denied =
      (await this.deps.guard.ensure(principal, "orders:cancel")) ??
      (input.refund === "now"
        ? await this.deps.guard.ensure(principal, "orders:refund")
        : undefined);
    if (denied) return denied;
    const { tenantId } = input;
    const now = this.deps.clock.now();
    const read = await readOrderMoney(this.deps.orders, input);
    if ("refusal" in read) return read.refusal;
    const { money } = read;
    const orderId = money.order.id.toString();
    const attemptId = input.attemptId.toLowerCase();
    let known: OrderCancellation | null;
    try {
      known = await this.deps.stored.findByOrder(orderId, tenantId);
    } catch (error) {
      return this.unavailable("reading the cancellation failed", tenantId, orderId, error);
    }
    if (known !== null) return this.again(tenantId, known, attemptId);

    const planned = await this.planRefund(input, money, orderId, now);
    if ("refusal" in planned) return planned.refusal;
    const cancellation: OrderCancellation = {
      orderId,
      attemptId,
      reason: input.reason,
      note: input.note,
      notifyCustomer: input.notifyCustomer,
      actorId: principal.id,
      createdAt: now,
    };
    let outcome: CancelOrderOutcome;
    try {
      outcome = await withTransactionRetry(TRANSACTION_ATTEMPTS, () =>
        this.deps.tenantUnitOfWork.run(tenantId, (tx) =>
          this.deps.cancellations.cancel({ tenantId, cancellation, ...planned.plan }, tx),
        ),
      );
    } catch (error) {
      return this.unavailable("cancelling the order failed", tenantId, orderId, error);
    }
    if (outcome.cancelled) return this.finish(tenantId, cancellation);
    switch (outcome.reason) {
      case "order_not_found":
        return refundFactsUnavailable();
      case "already_cancelled":
        return this.again(tenantId, outcome.cancellation, attemptId);
      case "money_changed":
        return moneyChanged(planned.balanceMinor);
      default:
        return BLOCKED[outcome.reason];
    }
  }

  private async planRefund(
    input: CancelOrderPageInput,
    money: OrderMoney,
    orderId: string,
    now: Date,
  ): Promise<
    | { readonly plan: Pick<CancelOrderInput, "paid" | "refund">; readonly balanceMinor: number }
    | { readonly refusal: AdminResponse }
  > {
    const { tenantId, refund, expectedRefundMinor } = input;
    const { paymentRef } = money.order;
    const paid = money.paymentStatus !== "pending" && money.paymentStatus !== "voided";
    if (paymentRef === undefined) {
      return refund === "now"
        ? { refusal: notRefundable("This order has no payment to refund") }
        : { plan: { paid }, balanceMinor: 0 };
    }
    const found = await readIntentOf(this.deps.payments, { tenantId, orderId, paymentRef });
    if ("refusal" in found) return found;
    const { intent } = found;
    const gate = newRefundBalance(money, intent, now);
    const balanceMinor = "balanceMinor" in gate ? gate.balanceMinor : 0;
    if (refund !== "now") {
      // Staff were told that nothing was received, and since then something was.
      return refund === "none" && balanceMinor > 0
        ? { refusal: moneyChanged(balanceMinor) }
        : { plan: { paid }, balanceMinor };
    }
    if ("refusal" in gate) return gate;
    if (balanceMinor !== expectedRefundMinor) return { refusal: moneyChanged(balanceMinor) };
    return {
      balanceMinor,
      plan: {
        paid,
        refund: {
          refundKey: `${orderRefundKeyBase(orderId)}:${input.attemptId.toLowerCase()}`,
          amountMinor: balanceMinor,
          currency: intent.amount.currency,
          refunds: intent.refunds,
          now,
        },
      },
    };
  }

  /** A repeat of the attempt that cancelled the order finishes what it had not, and gets its answer. */
  private again(
    tenantId: string,
    known: OrderCancellation,
    attemptId: string,
  ): Promise<AdminResponse> {
    return known.attemptId.toLowerCase() === attemptId
      ? this.finish(tenantId, known)
      : Promise.resolve(ALREADY_CANCELLED);
  }

  /** After the commit. Every step is safe to repeat, and none of them can undo the cancellation. */
  private async finish(tenantId: string, cancellation: OrderCancellation): Promise<AdminResponse> {
    const { orderId } = cancellation;
    const refund = await this.returnMoney(tenantId, cancellation);
    const found = await this.deps.orders.getOrder({ tenantId, orderId });
    if (found.status === 200) {
      const order = found.body as OrderForRefund & {
        readonly customerRef: string;
        readonly orderNumber: { readonly value: string };
      };
      await this.quietly("telling the customer", tenantId, orderId, async () => {
        if (!cancellation.notifyCustomer) return;
        const { customerRef, orderNumber } = order;
        await this.deps.notifications.notify(
          customerRef,
          orderNumber.value,
          "cancelled",
          tenantId,
          orderId,
        );
      });
      const { paymentRef } = order;
      if (paymentRef !== undefined && refund.state === "none") {
        // Only a payment that was never collected is voided; the port leaves any other one alone.
        await this.quietly("voiding the payment", tenantId, orderId, () =>
          this.deps.paymentVoid.voidPayment(paymentRef, tenantId),
        );
      }
    }
    return { status: 200, body: { orderId, status: "cancelled", refund } };
  }

  private async returnMoney(
    tenantId: string,
    { orderId, attemptId }: OrderCancellation,
  ): Promise<CancelledOrderRefund> {
    try {
      const request = await this.deps.refundRequests.findById(attemptId, tenantId);
      if (request === null) return await this.owed(tenantId, orderId);
      const { amountMinor, currency } = request;
      const answer = await this.deps.refundPage.sendStored(tenantId, attemptId);
      return { state: stateOf(answer), amountMinor, currency };
    } catch (error) {
      logger.error("order cancel: returning the money failed", {
        tenantId,
        orderId,
        error: error instanceof Error ? error.message : String(error),
      });
      return { state: "unconfirmed" };
    }
  }

  private async owed(tenantId: string, orderId: string): Promise<CancelledOrderRefund> {
    const read = await readOrderMoney(this.deps.orders, { tenantId, orderId });
    if ("refusal" in read) return { state: "later" };
    const { order, paymentStatus } = read.money;
    if (paymentStatus !== "paid" && paymentStatus !== "partially_refunded")
      return { state: "none" };
    const { paymentRef } = order;
    if (paymentRef === undefined) return { state: "later" };
    const found = await readIntentOf(this.deps.payments, { tenantId, orderId, paymentRef });
    if ("refusal" in found) return { state: "later" };
    return owedOf(read.money, found.intent, this.deps.clock.now());
  }

  private async quietly(
    what: string,
    tenantId: string,
    orderId: string,
    step: () => Promise<void>,
  ): Promise<void> {
    try {
      await step();
    } catch (error) {
      logger.warn(`order cancel: ${what} failed`, {
        tenantId,
        orderId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private unavailable(
    what: string,
    tenantId: string,
    orderId: string,
    error: unknown,
  ): AdminResponse {
    logger.error(`order cancel: ${what}`, {
      tenantId,
      orderId,
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      status: 503,
      body: {
        code: "ORDER_CANCEL_UNAVAILABLE",
        message: "The order was not cancelled. Try again in a moment.",
      },
    };
  }
}

function owedOf(money: OrderMoney, intent: IntentForRefund, now: Date): CancelledOrderRefund {
  const gate = newRefundBalance(money, intent, now);
  return "balanceMinor" in gate
    ? { state: "later", amountMinor: gate.balanceMinor, currency: intent.amount.currency }
    : { state: "later" };
}

/** Anything that is not a clear yes or a clear no may have been paid. */
function stateOf(answer: AdminResponse): CancelledOrderRefund["state"] {
  const { code } = (answer.body ?? {}) as { readonly code?: string };
  if (answer.status === 200 || code === "REFUND_NOT_RECORDED") return "refunded";
  if (code === "REFUND_REFUSED" || code === "NOT_REFUNDABLE") return "refused";
  return "unconfirmed";
}
