export const ORDER_REFUND_SOURCES = [
  "order_route",
  "returns",
  "payments_route",
  "backfill",
] as const;
export type OrderRefundSource = (typeof ORDER_REFUND_SOURCES)[number];

/** A completed money refund recorded against an order. */
export interface OrderRefundRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly orderId: string;
  readonly paymentIntentId: string | null;
  readonly paymentRefundId: string | null;
  readonly source: OrderRefundSource;
  readonly amountMinor: number;
  readonly currency: string;
  readonly refundedAt: Date;
  readonly recordedAt: Date;
}
export type OrderRefundInsert = Omit<OrderRefundRecord, "recordedAt">;

export function assertOrderRefundInsert(record: OrderRefundInsert, tenantId: string): void {
  if (
    record.tenantId !== tenantId ||
    !Number.isInteger(record.amountMinor) ||
    record.amountMinor <= 0 ||
    record.currency.length !== 3 ||
    !ORDER_REFUND_SOURCES.some((source) => source === record.source) ||
    (record.paymentRefundId !== null && record.paymentIntentId === null)
  ) {
    throw new Error("Invalid order refund insert");
  }
}

export function sumCompletedMinor(records: readonly { readonly amountMinor: number }[]): number {
  return records.reduce((total, record) => total + record.amountMinor, 0);
}

/** Same UUID shape and case-insensitive matching as the migration's PostgreSQL regex. */
export function isOrderRefundUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** SQL's NULL-key history exception is backfill; live missing keys are payments_route. */
export function classifyRefundSource(
  key: string | null | undefined,
  orderId: string,
): OrderRefundSource {
  if (key == null) return "payments_route";
  // PostgreSQL renders UUIDs as lowercase text. Prefix comparison itself is case-sensitive.
  const normalizedOrderId = orderId.toLowerCase();
  if (key.startsWith(`${normalizedOrderId}:order-refund`)) return "order_route";
  const prefix = key.slice(0, 36);
  if (
    key.length === 43 &&
    key.slice(36).toLowerCase() === ":refund" &&
    isOrderRefundUuid(prefix) &&
    prefix.toLowerCase() !== normalizedOrderId
  )
    return "returns";
  return "payments_route";
}
