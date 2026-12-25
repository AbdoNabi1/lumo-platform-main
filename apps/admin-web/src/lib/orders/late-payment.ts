import type { OrderHistoryEntryDto } from "@/lib/api/orders";

const PAID: ReadonlySet<string> = new Set(["paid", "payment_received"]);

export interface LatePayment {
  readonly at: string;
  /** The row that only says again what the order's status was before the payment. Not news to staff. */
  readonly repeated?: OrderHistoryEntryDto;
}

/** The first money of an order that was already cancelled when it came (wave 3b-3b, `Order.recordLatePayment`). */
export function latePaymentOf(history: readonly OrderHistoryEntryDto[]): LatePayment | undefined {
  const index = history.findIndex((entry) => PAID.has(entry.type));
  const payment = history[index];
  const before = history.slice(0, Math.max(0, index));
  if (payment === undefined || !before.some((entry) => entry.type === "cancelled")) {
    return undefined;
  }
  const next = history[index + 1];
  return {
    at: payment.occurredAt,
    ...(next !== undefined && next.type === before.at(-1)?.type ? { repeated: next } : {}),
  };
}
