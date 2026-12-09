import type { OrderRefundSource } from "./order-refund-record";

export const refundKeyOrderId = "00000000-0000-4000-8000-000000000050";
const otherId = "aaaaaaaa-0000-4000-8000-000000000002";

// NULL is deliberately classified differently for historical backfill and live events.
export const refundKeyCases: readonly {
  key: string | null;
  live: OrderRefundSource;
  backfill: OrderRefundSource;
}[] = [
  { key: `${refundKeyOrderId}:order-refund`, live: "order_route", backfill: "order_route" },
  { key: `${refundKeyOrderId}:order-refund:2`, live: "order_route", backfill: "order_route" },
  { key: `${otherId}:refund`, live: "returns", backfill: "returns" },
  { key: `${otherId.toUpperCase()}:refund`, live: "returns", backfill: "returns" },
  { key: `${refundKeyOrderId}:refund`, live: "payments_route", backfill: "payments_route" },
  { key: `${refundKeyOrderId}:ORDER-REFUND`, live: "payments_route", backfill: "payments_route" },
  { key: "direct-refund", live: "payments_route", backfill: "payments_route" },
  { key: null, live: "payments_route", backfill: "backfill" },
];
