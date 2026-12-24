import type { ReturnDispositionValue } from "../domain/value-objects/return-disposition";
import type { ReturnLineOutcome } from "../domain/value-objects/accept-decision";
import type { ReturnRefusalError } from "../domain/errors";

export interface ReturnStockLine {
  readonly orderItemRef: string;
  readonly productRef: string;
  readonly variantRef: string | null;
  readonly quantity: number;
  readonly disposition: ReturnDispositionValue;
  readonly itemId: string | null;
}
export interface ReturnStockRequest {
  readonly tenantId: string;
  readonly returnId: string;
  readonly orderRef: string;
  readonly orderRefAliases: readonly string[];
  readonly actorId: string;
  readonly lines: readonly ReturnStockLine[];
  readonly orderLineIdentities: readonly {
    readonly productId: string;
    readonly variantId: string | null;
  }[];
}
export interface AcceptPreviewDto {
  readonly lines: readonly {
    readonly orderItemRef: string;
    readonly requestedQuantity: number;
    readonly candidates: readonly {
      readonly itemId: string;
      readonly warehouseId: string;
      readonly warehouseName: string | null;
      readonly remaining: number;
    }[];
    readonly poolState: "eligible" | "exhausted" | "absent" | "review" | "pending";
    readonly shipmentPending: boolean;
    readonly manualReturnRestock:
      | {
          readonly state: "known";
          readonly quantity: number;
          readonly scope: "variant_since_first_shipment";
        }
      | { readonly state: "unavailable" };
  }[];
}
export type ReturnStockRefusal =
  | {
      readonly code: "RESTOCK_LOCATION_REQUIRED";
      readonly lines: readonly {
        readonly orderItemRef: string;
        readonly candidates: readonly {
          readonly itemId: string;
          readonly warehouseId: string;
          readonly warehouseName: string | null;
          readonly remaining: number;
        }[];
      }[];
    }
  | {
      readonly code: "RESTOCK_REVIEW_REQUIRED";
      readonly lines: readonly { readonly orderItemRef: string; readonly reason: string }[];
    }
  | { readonly code: "SHIPMENT_STOCK_PENDING"; readonly fulfilmentIds: readonly string[] }
  | { readonly code: "RESTOCK_UNAVAILABLE" };
export type ReturnStockResult =
  | { readonly ok: true; readonly lines: readonly ReturnLineOutcome[] }
  | { readonly ok: false; readonly refusal: ReturnStockRefusal };
export interface ReturnStockPort {
  preview(request: ReturnStockRequest, tx: unknown): Promise<AcceptPreviewDto>;
  apply(request: ReturnStockRequest, tx: unknown): Promise<ReturnStockResult>;
}
export class ReturnStockRefusedError extends Error {
  constructor(readonly refusal: ReturnRefusalError) {
    super(refusal.message);
  }
}

/** Reports a return outcome to Orders — reference-only, Returns never modifies orders itself. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface OrdersPort {
  reportReturnOutcome(orderRef: string, status: string, tenantId: string): Promise<void>;
}

/** Sends a best-effort lifecycle notification — reference-only, never blocks a transition's own result. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface NotificationPort {
  notify(orderRef: string, status: string, tenantId: string): Promise<void>;
}

/** What became of the money of one return, as Payments holds it. */
export type RefundSettlement = "completed" | "unconfirmed" | "refused" | "not_started";

/** Every refund Payments holds under the keys of one return (`<returnId>:refund` and `<returnId>:refund:<n>`). */
export interface ReturnRefundAttempts {
  readonly settlement: RefundSettlement;
  /** The payment and the refund that decided `settlement`; null when there is none. */
  readonly paymentIntentId: string | null;
  readonly refundId: string | null;
  /** The key of a refund that is still open, sent or not: only that key may continue it. */
  readonly openKey: string | null;
  /** The open refund was never sent and is still young enough that someone may be about to send it. */
  readonly openMayStillBeSent: boolean;
  /** How many refunds were ever recorded under this return's keys. */
  readonly attempts: number;
  /** A failed refund with no recorded reason: written before reasons were kept, so it does not prove nothing was paid. */
  readonly unproven: boolean;
  /** Any sent refund on the order's payments, this return's or not, whose outcome nobody knows yet. */
  readonly orderHasUnconfirmed: boolean;
}

export const NO_RETURN_REFUNDS: ReturnRefundAttempts = {
  settlement: "not_started",
  paymentIntentId: null,
  refundId: null,
  openKey: null,
  openMayStillBeSent: false,
  attempts: 0,
  unproven: false,
  orderHasUnconfirmed: false,
};

/** Only `completed` means money was returned. */
export type RefundRequestResult =
  | { readonly state: "completed" }
  /** Sent, and nobody knows yet whether it was paid. */
  | { readonly state: "unconfirmed"; readonly refundId: string }
  | { readonly state: "refused" }
  /** Not sent: another refund on the payment is unconfirmed. */
  | { readonly state: "blocked" }
  /** Not sent: no payment of the order has this much left, or the key belongs to another amount. */
  | { readonly state: "not_possible" };

/** Refunds through Payments — reference-only, retry-safe (idempotency key). The amount is caller-provided; Returns never calculates it. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter. */
export interface PaymentsPort {
  /** Read-only. Answers for every id asked about; a failed read rejects, it never reads as "not started". */
  readRefunds(
    orderRef: string,
    returnIds: readonly string[],
    tenantId: string,
  ): Promise<ReadonlyMap<string, ReturnRefundAttempts>>;
  requestRefund(
    orderRef: string,
    amountMinor: number,
    currency: string,
    idempotencyKey: string,
    tenantId: string,
  ): Promise<RefundRequestResult>;
}

/**
 * Verifies a staff-decided refund amount does not exceed the refundable ceiling for the order
 * (Phase A.1, F-04) — reference-only, Returns never computes the ceiling itself (Returns prices
 * nothing, by design). Optional: when unwired, behavior is unchanged from before this port
 * existed, same convention as Orders' `PaymentVerificationPort`. ADR-0014 (WP-10, T10.3): `tenantId` is an explicit per-call parameter.
 */
export interface RefundVerificationPort {
  isRefundable(
    orderRef: string,
    amountMinor: number,
    currency: string,
    tenantId: string,
  ): Promise<boolean>;
}

/**
 * Verifies a return shipment with Shipping — reference-only, Returns never owns the shipment lifecycle itself. ADR-0014
 * (WP-10, T10.3): `tenantId` is an explicit per-call parameter. OPTIONAL everywhere and never defaulted to a stub: no
 * production Shipping adapter exists, so the legacy receipt stays an unverified staff receipt.
 */
export interface ShippingPort {
  verifyReturnShipment(orderRef: string, tenantId: string): Promise<boolean>;
}

/**
 * Runs `work` in ONE tenant-scoped transaction (the tenant GUC is applied BEFORE `work`, so row-level security sees it
 * for every statement). Returns-local so this context imports neither `@platform/db` nor `@platform/inventory`; the
 * admin composition root supplies the implementation (structurally the inventory `TenantUnitOfWork`). Throwing rolls
 * back every write made inside; `tx` is the adapter's opaque context.
 */
export interface TenantScopedUnitOfWork {
  run<T>(tenantId: string, work: (tx: unknown) => Promise<T>): Promise<T>;
}

/** One line of an order as Orders recorded it — the authority for what may be returned. */
export interface ReturnOrderLine {
  /** Canonical lowercase uuid of the order line. */
  readonly orderItemRef: string;
  readonly productRef: string;
  /** The variant snapshot of the line; `null` for an order placed before variants were tracked. */
  readonly variantRef: string | null;
  readonly quantity: number;
}

/** What Returns needs to know about one tenant order, read in the caller's transaction. */
export interface ReturnOrderFacts {
  /** The canonical (trimmed, lowercase, hyphenated) order id; the only spelling a NEW return ever stores. */
  readonly canonicalRef: string;
  /** Informational only, NEVER a gate: a completed order is `closed` and stays returnable (C-B1). */
  readonly open: boolean;
  /** The order's history holds a `cancelled` event (even if it was closed afterwards). */
  readonly cancelled: boolean;
  /**
   * Something physical can come back: a matching `order_shipment` deduction, a fulfilment with `dispatchedAt`, or a
   * proven pre-cutover dispatch (dispatched/in transit/out for delivery/delivered/delivery failed/returned status or
   * `deliveredAt`). The order being `closed` alone is NOT evidence.
   */
  readonly hasShipmentEvidence: boolean;
  /** Canonical uuid plus the DISTINCT historical fulfilment spellings that are canonical up to case/whitespace (L-A1). */
  readonly orderRefAliases: readonly string[];
  readonly lines: readonly ReturnOrderLine[];
}

export interface ReturnOrdersPort {
  /**
   * FIRST statement of create/accept: normalize the ref (trim, hyphenated UUID, lowercase) BEFORE locking, lock the
   * order row, then read order + aliases + evidence in the SAME tx. `null` = no such order (also another tenant's,
   * also a non-UUID ref); nothing is locked in that case.
   */
  lockAndReadInTx(
    orderRef: string,
    tenantId: string,
    tx: unknown,
  ): Promise<ReturnOrderFacts | null>;
  /** The same read without the lock (list / preview). */
  readInTx(orderRef: string, tenantId: string, tx: unknown): Promise<ReturnOrderFacts | null>;
}
