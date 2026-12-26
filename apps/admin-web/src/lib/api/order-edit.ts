import {
  isOrderEditOutcome,
  isOrderEditPreview,
  type OrderEditBody,
  type OrderEditChanges,
  type OrderEditOutcomeDto,
  type OrderEditPreview,
} from "@/lib/orders/order-edit";
import { mutateAdminApi, type MutationResult } from "./client";

const editsPath = (orderId: string) => `/api/v1/orders/${encodeURIComponent(orderId)}/edits`;

/** `POST /orders/:orderId/edits/preview` (`orders:edit`): what the edit would do; stores nothing. */
export function previewOrderEdit(
  orderId: string,
  body: OrderEditChanges,
): Promise<MutationResult<OrderEditPreview>> {
  return mutateAdminApi(
    `${editsPath(orderId)}/preview`,
    { method: "POST", body, readBodyOn409: true },
    isOrderEditPreview,
  );
}

/** `POST /orders/:orderId/edits` (`orders:edit`). Sends no idempotency key; `attemptId` is what makes it safe. */
export function saveOrderEdit(
  orderId: string,
  body: OrderEditBody,
): Promise<MutationResult<OrderEditOutcomeDto>> {
  return mutateAdminApi(
    editsPath(orderId),
    { method: "POST", body, readBodyOn409: true },
    isOrderEditOutcome,
  );
}
