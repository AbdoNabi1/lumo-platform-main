import type { Order, OrderController, OrderRefundRequest } from "@platform/orders";
import type { NotificationPort, PaymentNotificationEvent } from "@platform/payments";
import { logger } from "@platform/utils";
import { orderMailVariables } from "./notification-mail-data";
import { guardedTrigger, type MailNotifier } from "./notification-trigger";

/** What staff chose when they asked for a refund, by the refund's key. `null`: nobody was asked. */
export interface RefundChoiceReader {
  findByKey(
    refundKey: string,
    tenantId: string,
  ): Promise<Pick<OrderRefundRequest, "notifyCustomer"> | null>;
}

/**
 * Wave 2b: Payments' `NotificationPort` over the templated notifier. It replaces the generic "Payment
 * for order X status changed to Y" mail (D41): the only thing mailed from here is a COMPLETED REFUND
 * (`order_refunded`), once per refund (the refund id is the event, so two partial refunds are two
 * mails and a replayed settle is none). Every other payment status says nothing to the customer.
 *
 * `orderRef` is the order id. The order is read to learn its customer, number and currency. Called
 * best-effort from the settle step; this adapter swallows and logs too (D42).
 */
export class PaymentsNotificationAdapter implements NotificationPort {
  private readonly notifier: MailNotifier;
  private readonly orders: Pick<OrderController, "getOrder">;
  private readonly choices: RefundChoiceReader | undefined;

  constructor(
    notifier: MailNotifier,
    orders: Pick<OrderController, "getOrder">,
    choices?: RefundChoiceReader,
  ) {
    this.notifier = notifier;
    this.orders = orders;
    this.choices = choices;
  }

  /**
   * Read from what staff asked for, so it holds however and whenever the refund is settled. When it cannot be
   * read the mail is sent: silence about money is worse than one mail too many.
   */
  private async mayTell(refundKey: string | undefined, tenantId: string): Promise<boolean> {
    if (refundKey === undefined || this.choices === undefined) return true;
    try {
      return (await this.choices.findByKey(refundKey, tenantId))?.notifyCustomer !== false;
    } catch (error) {
      logger.warn("refund mail: the staff's choice could not be read, sending", {
        tenantId,
        error: error instanceof Error ? error.message : String(error),
      });
      return true;
    }
  }

  async notify(
    orderRef: string,
    _status: string,
    tenantId: string,
    event?: PaymentNotificationEvent,
  ): Promise<void> {
    if (event?.kind !== "refund_completed") return;
    if (!(await this.mayTell(event.refundKey, tenantId))) return;
    await guardedTrigger("order_refunded", { tenantId, orderRef }, async () => {
      const response = await this.orders.getOrder({ tenantId, orderId: orderRef });
      if (response.status !== 200) return { ok: false, error: { code: "ORDER_NOT_FOUND" } };
      const order = response.body as Order;
      const variables = orderMailVariables(order);
      return this.notifier.execute({
        tenantId,
        template: "order_refunded",
        eventKey: `${orderRef}:${event.refundId}`,
        sourceRef: `payments:${variables["order_number"] ?? orderRef}`,
        recipientRef: order.customerRef,
        variables: {
          order_number: variables["order_number"] ?? "",
          customer_ref: order.customerRef,
          currency: event.currency,
          refund_minor: String(event.amountMinor),
        },
      });
    });
  }
}
