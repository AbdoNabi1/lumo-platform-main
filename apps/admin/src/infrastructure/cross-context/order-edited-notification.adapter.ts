import type { OrderEdit } from "@platform/orders";
import { editedOrderMailVariables } from "./notification-mail-data";
import { guardedTrigger, type MailNotifier } from "./notification-trigger";

/** Wave 3b-4b: tells the customer what an edit of their order saved. */
export interface OrderEditedMail {
  edited(input: {
    readonly tenantId: string;
    readonly orderNumber: string;
    readonly customerRef: string;
    readonly edit: OrderEdit;
  }): Promise<void>;
}

/**
 * The `order_updated` mail over the templated notifier. The caller starts it only for the save that stored the edit,
 * after its commit, and does not wait. Idempotency: `order_updated:<orderId>:<attemptId>`. Best effort: a failure is
 * logged and the save's answer is unchanged (D42).
 */
export class OrderEditedNotificationAdapter implements OrderEditedMail {
  constructor(private readonly notifier: MailNotifier) {}

  async edited({
    tenantId,
    orderNumber,
    customerRef,
    edit,
  }: Parameters<OrderEditedMail["edited"]>[0]): Promise<void> {
    await guardedTrigger("order_updated", { tenantId, orderRef: edit.orderId }, () =>
      this.notifier.execute({
        tenantId,
        template: "order_updated",
        eventKey: `${edit.orderId}:${edit.attemptId}`,
        sourceRef: `orders:${orderNumber}`,
        recipientRef: customerRef,
        variables: editedOrderMailVariables(orderNumber, customerRef, edit.after),
      }),
    );
  }
}
