import {
  orderCancelAnswer,
  type CancelReason,
  type CancelRefundChoice,
  type OrderCancelAnswer,
} from "@/lib/orders/cancel";
import { mutateAdminApi, type MutationResult } from "./client";
import { PROVIDER_TIMEOUT_MS } from "./provider-timeout";

export interface CancelOrderBody {
  /** Names this cancellation: posted again it finishes the same one, and never pays twice. */
  readonly attemptId: string;
  readonly reason: CancelReason;
  readonly note?: string;
  readonly notifyCustomer: boolean;
  readonly refund: CancelRefundChoice;
  /** With `now`: the sum staff confirmed. */
  readonly expectedRefundMinor?: number;
}

/** `POST /orders/:orderId/cancel` (`orders:cancel`). Sends no idempotency key; `attemptId` is what makes it safe. */
export function cancelOrder(
  orderId: string,
  body: CancelOrderBody,
): Promise<MutationResult<OrderCancelAnswer>> {
  return mutateAdminApi(
    `/api/v1/orders/${encodeURIComponent(orderId)}/cancel`,
    { method: "POST", timeoutMs: PROVIDER_TIMEOUT_MS, body },
    orderCancelAnswer(orderId),
  );
}
