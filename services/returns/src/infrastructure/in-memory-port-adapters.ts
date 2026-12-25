import {
  NO_RETURN_REFUNDS,
  type NotificationPort,
  type OrdersPort,
  type PaymentsPort,
  type RefundRequestResult,
  type RefundVerificationPort,
  type ReturnRefundAttempts,
} from "../application/ports";

/**
 * Offline in-memory stub adapters for the reference-only outbound ports. Production swaps these for the real
 * Orders/Payments adapters at the composition root — unchanged interface. There is deliberately NO stub for
 * `InventoryPort` (stock moves only through the versioned accept decision) and NO always-true `ShippingPort` (a receipt
 * is never "verified" by a stub).
 */
export class InMemoryOrdersAdapter implements OrdersPort {
  async reportReturnOutcome(): Promise<void> {
    // Offline stub: no-op. Production swaps this for the Orders adapter.
  }
}

export class InMemoryNotificationAdapter implements NotificationPort {
  async notify(): Promise<void> {
    // Offline stub: no-op. Production swaps this for the Notifications adapter.
  }
}

/**
 * Offline stub: every refund is paid at once, and remembered, so a return refunded through it reads as
 * refunded. Production swaps this for the Payments adapter.
 */
export class InMemoryPaymentsAdapter implements PaymentsPort {
  private readonly paid = new Set<string>();

  readRefunds(
    _orderRef: string,
    returnIds: readonly string[],
    tenantId: string,
  ): Promise<ReadonlyMap<string, ReturnRefundAttempts>> {
    return Promise.resolve(
      new Map<string, ReturnRefundAttempts>(
        returnIds.map((id) => [
          id,
          this.paid.has(`${tenantId}|${id}`)
            ? { ...NO_RETURN_REFUNDS, settlement: "completed", attempts: 1 }
            : NO_RETURN_REFUNDS,
        ]),
      ),
    );
  }

  requestRefund(
    _orderRef: string,
    _amountMinor: number,
    _currency: string,
    idempotencyKey: string,
    tenantId: string,
  ): Promise<RefundRequestResult> {
    this.paid.add(`${tenantId}|${idempotencyKey.replace(/:refund(:\d+)?$/, "")}`);
    return Promise.resolve({ state: "completed" });
  }
}

/** Offline stub for `RefundVerificationPort` — always verifies (no backing store to check against, same convention as `InMemoryPaymentVerificationAdapter` in Orders). Production swaps this for a real Orders/Payments-backed check. */
export class InMemoryRefundVerificationAdapter implements RefundVerificationPort {
  async isRefundable(): Promise<boolean> {
    return true;
  }
}
