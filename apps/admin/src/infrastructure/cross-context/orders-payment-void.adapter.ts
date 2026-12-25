import type { PaymentVoidPort } from "@platform/orders";
import type { PaymentController } from "@platform/payments";
import { type Logger, logger as defaultLogger } from "@platform/utils";

/**
 * Real `PaymentVoidPort` (G-126, G-129): when staff cancel an order that was never paid, the payment opened for it is
 * cancelled too, at the provider and in Payments (`VoidPayment`), so the customer is not charged for a dead order.
 * Payments leaves a collected payment alone.
 *
 * Best-effort, never throws: the order is already cancelled when this runs. A problem is logged with ids only — no
 * name, phone, email or the PSP's message.
 */
export class OrdersPaymentVoidAdapter implements PaymentVoidPort {
  private readonly payments: Pick<PaymentController, "voidIntent">;
  private readonly logger: Logger;

  constructor(payments: Pick<PaymentController, "voidIntent">, logger: Logger = defaultLogger) {
    this.payments = payments;
    this.logger = logger;
  }

  async voidPayment(paymentRef: string, tenantId: string): Promise<void> {
    try {
      const { status, body } = await this.payments.voidIntent({
        tenantId,
        paymentIntentId: paymentRef,
      });
      if (status !== 200) {
        this.logger.warn("OrdersPaymentVoidAdapter: Payments refused to cancel the payment", {
          paymentRef,
          status,
        });
      } else if ((body as { status?: unknown } | null)?.status === "authorized") {
        this.logger.warn(
          "OrdersPaymentVoidAdapter: the customer's card is still held at the provider",
          { paymentRef },
        );
      }
    } catch {
      this.logger.warn("OrdersPaymentVoidAdapter: voiding the payment failed", { paymentRef });
    }
  }
}
