import type { Principal } from "@platform/contracts";
import type { OrderRefundRecord } from "@platform/orders";
import { logger, toErrorEnvelope, UnexpectedError } from "@platform/utils";
import type { WiredAdmin } from "../composition";
import type { AdminResponse } from "../interfaces/admin-response";

/**
 * The order's money record is a REQUIRED fact wherever a decision depends on it (the payment status, a
 * refund balance, a COD amount, a label, a fulfilment). A successful read with no rows legitimately says
 * "nothing refunded"; a rejected read or a non-200 says NOTHING — it must never be turned into a zero.
 * Every reader below answers `{ ok: false, response }` instead, and the caller stops before any side effect.
 */
type OrdersAdmin = Pick<WiredAdmin, "orders">;

/** What a caller that needs these facts but cannot read them answers: generic, no provider/DB text. */
export function refundFactsUnavailable(): AdminResponse {
  return {
    status: 503,
    body: toErrorEnvelope(new UnexpectedError("The order's refund facts are unavailable")),
  };
}

/** Refusals a reader may pass through unchanged: the principal is not allowed, or the order is not there. */
const PASS_THROUGH_STATUSES: ReadonlySet<number> = new Set([401, 403, 404]);

function unusable(response: AdminResponse): AdminResponse {
  return PASS_THROUGH_STATUSES.has(response.status) ? response : refundFactsUnavailable();
}

export type RefundTotalsRead =
  | { readonly ok: true; readonly byOrder: ReadonlyMap<string, number> }
  | { readonly ok: false; readonly response: AdminResponse };

export type RefundRecordsRead =
  | { readonly ok: true; readonly records: readonly OrderRefundRecord[] }
  | { readonly ok: false; readonly response: AdminResponse };

/**
 * Σ recorded refunds of each given order, ONE read. An order with no refund is absent from the map (use
 * `completedMinorOf`). No order ids needs no read.
 */
export async function refundTotalsFor(
  admin: OrdersAdmin,
  principal: Principal,
  tenantId: string,
  orderIds: readonly string[],
): Promise<RefundTotalsRead> {
  if (orderIds.length === 0) return { ok: true, byOrder: new Map() };
  let response: AdminResponse;
  try {
    response = await admin.orders.refundTotalsOf(principal, { tenantId, orderIds });
  } catch (error) {
    logger.error("order refund totals read failed", {
      tenantId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, response: refundFactsUnavailable() };
  }
  if (response.status !== 200) return { ok: false, response: unusable(response) };
  if (!(response.body instanceof Map)) return { ok: false, response: refundFactsUnavailable() };
  return { ok: true, byOrder: response.body as ReadonlyMap<string, number> };
}

/** One order's recorded refunds. Same failure rule as {@link refundTotalsFor}. */
export async function refundRecordsFor(
  admin: OrdersAdmin,
  principal: Principal,
  tenantId: string,
  orderId: string,
): Promise<RefundRecordsRead> {
  let response: AdminResponse;
  try {
    response = await admin.orders.orderRefunds(principal, { tenantId, orderId });
  } catch (error) {
    logger.error("order refund records read failed", {
      tenantId,
      orderId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { ok: false, response: refundFactsUnavailable() };
  }
  if (response.status !== 200) return { ok: false, response: unusable(response) };
  if (!Array.isArray(response.body)) return { ok: false, response: refundFactsUnavailable() };
  return { ok: true, records: response.body as readonly OrderRefundRecord[] };
}

/** An order's recorded refund sum from a successful totals read (absent = nothing refunded). */
export function completedMinorOf(byOrder: ReadonlyMap<string, number>, orderId: string): number {
  return byOrder.get(orderId) ?? 0;
}
