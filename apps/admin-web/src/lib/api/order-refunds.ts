import {
  refundUnitsAnswer,
  type RefundPaidAnswer,
  type RefundUnconfirmedAnswer,
} from "@/lib/orders/refund-answer";
import { readRefundContext, type RefundContextDto } from "@/lib/orders/refund-context";
import type { RefundIntentLine } from "@/lib/orders/refund-draft";
import { isRecord } from "@/lib/returns/check";
import { getAdminApi, mutateAdminApi, type MutationResult } from "./client";
import { PROVIDER_TIMEOUT_MS } from "./provider-timeout";

/** Wave 3b-2b — the refund page's two routes. */

export type FetchRefundContextResult =
  | { readonly outcome: "ok"; readonly context: RefundContextDto }
  /** The API has no such route, or answers a version this page does not know. */
  | { readonly outcome: "outdated" }
  | { readonly outcome: "unauthorized" }
  | { readonly outcome: "error" };

/** Call it only AFTER the order itself was read: a 404 is then the missing route of an older API. */
export async function fetchRefundContext(orderId: string): Promise<FetchRefundContextResult> {
  const result = await getAdminApi(
    `/api/v1/orders/${encodeURIComponent(orderId)}/refund-context`,
    isRecord,
  );
  if (result.outcome === "not_found") return { outcome: "outdated" };
  if (result.outcome === "unauthorized") return { outcome: "unauthorized" };
  const context = result.outcome === "ok" ? readRefundContext(result.data, orderId) : null;
  if (context === null) return { outcome: "error" };
  return context === "outdated" ? { outcome: "outdated" } : { outcome: "ok", context };
}

export interface RefundUnitsBody {
  /** Names this refund: the same one posted again can never pay twice. */
  readonly attemptId: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly shippingMinor: number;
  readonly lines: readonly RefundIntentLine[];
  readonly reason?: string;
  readonly notifyCustomer: boolean;
}

/**
 * `POST /orders/:orderId/refunds` (`orders:refund`). A path of its own: an older API answers 404, where a wider body on
 * the older route would have refunded the whole balance. Sends no idempotency key; `attemptId` is what makes it safe.
 */
export function refundOrderUnits(
  orderId: string,
  body: RefundUnitsBody,
): Promise<MutationResult<RefundPaidAnswer | RefundUnconfirmedAnswer>> {
  return mutateAdminApi(
    `/api/v1/orders/${encodeURIComponent(orderId)}/refunds`,
    { method: "POST", timeoutMs: PROVIDER_TIMEOUT_MS, body },
    refundUnitsAnswer,
  );
}
