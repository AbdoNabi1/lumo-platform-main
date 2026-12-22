import type {
  NotificationPort,
  OrdersPort,
  PaymentsPort,
  RefundVerificationPort,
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

export class InMemoryPaymentsAdapter implements PaymentsPort {
  async requestRefund(): Promise<void> {
    // Offline stub: no-op. Production swaps this for the Payments adapter.
  }
}

/** Offline stub for `RefundVerificationPort` — always verifies (no backing store to check against, same convention as `InMemoryPaymentVerificationAdapter` in Orders). Production swaps this for a real Orders/Payments-backed check. */
export class InMemoryRefundVerificationAdapter implements RefundVerificationPort {
  async isRefundable(): Promise<boolean> {
    return true;
  }
}
