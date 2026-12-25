"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import type { MutationResult } from "@/lib/api/client";
import { toFormState } from "@/lib/api/mutation";
import { cancelOrder, type CancelOrderBody } from "@/lib/api/order-cancel";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import {
  CANCEL_NOTE_MAX,
  CANCEL_REASONS,
  CANCEL_REFUND_CHOICES,
  type OrderCancelAnswer,
  type OrderCancelState,
} from "@/lib/orders/cancel";
import { refundUnknown } from "@/lib/orders/refund-state";
import { accountRefusal } from "@/lib/returns/account-guard";
import { positive, uuid } from "@/lib/returns/check";
import type { Dictionary } from "@/messages/en";

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

/** What the page posted, or `null`: nothing that is not exactly a confirmed cancellation is sent. */
function cancelBody(formData: FormData): CancelOrderBody | null {
  const attemptId = field(formData, "attemptId");
  const reason = CANCEL_REASONS.find((one) => one === field(formData, "reason"));
  const refund = CANCEL_REFUND_CHOICES.find((one) => one === field(formData, "refund"));
  const note = field(formData, "note").trim();
  const notify = field(formData, "notifyCustomer");
  const posted = field(formData, "expectedRefundMinor");
  const expected = /^\d{1,15}$/.test(posted) ? Number(posted) : null;
  if (
    !uuid(attemptId) ||
    reason === undefined ||
    refund === undefined ||
    note.length > CANCEL_NOTE_MAX ||
    (notify !== "true" && notify !== "false") ||
    (refund === "now" ? !positive(expected) : posted !== "")
  ) {
    return null;
  }
  return {
    attemptId,
    reason,
    ...(note === "" ? {} : { note }),
    notifyCustomer: notify === "true",
    refund,
    ...(expected === null ? {} : { expectedRefundMinor: expected }),
  };
}

function answerOf(
  result: MutationResult<OrderCancelAnswer> | null,
  t: Dictionary,
): OrderCancelState {
  const k = t.orderCancel;
  if (result === null) return refundUnknown(k.lost);
  const refused = (message: string, pending: "clear" | "clear_if_new" = "clear_if_new") =>
    ({ ...refundUnknown(message), kind: "refused", pending }) as const;
  switch (result.outcome) {
    case "ok":
      return { status: "cancelled", refund: result.data.refund };
    case "error":
      return refundUnknown(result.code === "ORDER_CANCEL_UNAVAILABLE" ? k.unavailable : k.lost);
    // the order had been read: only the route itself can be missing, and then nothing was cancelled
    case "not_found":
      return refused(k.outdated);
    case "conflict":
      switch (result.code) {
        case "ORDER_ALREADY_CANCELLED":
          return refused(k.alreadyCancelled, "clear");
        case "ORDER_NOT_CANCELLABLE":
          return refused(k.notCancellable);
        case "ORDER_ALREADY_SHIPPED":
          return refused(k.blockedShipped);
        case "CARRIER_LABEL_ACTIVE":
          return refused(k.blockedLabel);
        case "REFUND_AMOUNT_CHANGED":
        case "NOT_REFUNDABLE":
          return refused(k.amountChanged);
        case "REFUND_UNCONFIRMED":
          return refused(k.refundUnconfirmed);
        default:
          return refundUnknown(k.lost);
      }
    default: {
      const said = toFormState(result, t.formErrors);
      return refused(said.status === "error" ? said.message : k.lost);
    }
  }
}

/** Wave 3b-3 — cancels the order as confirmed; its money goes back only after that, once per attempt id. */
export async function cancelOrderAction(
  _previous: OrderCancelState,
  formData: FormData,
): Promise<OrderCancelState> {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  const t = dictionaryFor(isLocale(stored) ? stored : DEFAULT_LOCALE);
  const orderId = field(formData, "orderId");
  const body = cancelBody(formData);
  if (orderId === "" || body === null) {
    return { ...refundUnknown(t.formErrors.invalid), kind: "input", sent: false };
  }
  const refusal = await accountRefusal(formData, t);
  if (refusal === "unnamed") {
    return { ...refundUnknown(t.returnGuard.reloadRequired), kind: "reload", sent: false };
  }
  if (refusal !== null) return refusal;

  const answer = answerOf(await cancelOrder(orderId, body).catch(() => null), t);
  // whatever the answer was: it may have been cancelled, or something stands in the way that the page did not show
  revalidatePath("/orders");
  revalidatePath(`/orders/${orderId}`);
  revalidatePath(`/orders/${orderId}/returns`);
  return answer;
}
