"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { newIdempotencyKey, toFormState } from "@/lib/api/mutation";
import type { MutationResult } from "@/lib/api/client";
import { refundOrderUnits, type RefundUnitsBody } from "@/lib/api/order-refunds";
import { checkRefund, settleRefund } from "@/lib/api/payments";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import type { RefundSettlementAnswer } from "@/lib/orders/refund-answer";
import { REFUND_LINE_SOURCES } from "@/lib/orders/refund-context";
import { REFUND_REASON_MAX, type RefundIntentLine } from "@/lib/orders/refund-draft";
import { refundResultState } from "@/lib/orders/refund-result";
import { REFUND_NOTE_MAX, type RefundSettlementState } from "@/lib/orders/refund-settlement";
import { refundUnknown, type RefundActionState } from "@/lib/orders/refund-state";
import { accountRefusal } from "@/lib/returns/account-guard";
import { count, filled, listOf, oneOf, optional, positive, shape, uuid } from "@/lib/returns/check";
import type { Dictionary } from "@/messages/en";

/**
 * Wave 3b-2a — the two ways out of an unconfirmed refund: ask the provider again, or say what the provider's dashboard
 * shows. Neither sends money. Both name the refund the page showed, and act only for the account that read it.
 *
 * Wave 3b-2b — `refundUnitsAction`, the refund page's own: it DOES send money, once per attempt id.
 */

interface RefundTarget {
  readonly orderId: string;
  readonly paymentIntentId: string;
  readonly refundId: string;
}

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

async function dictionary(): Promise<Dictionary> {
  const stored = (await cookies()).get(LOCALE_COOKIE)?.value;
  return dictionaryFor(isLocale(stored) ? stored : DEFAULT_LOCALE);
}

async function perform(
  formData: FormData,
  send: (target: RefundTarget) => Promise<MutationResult<RefundSettlementAnswer>> | "invalid",
): Promise<RefundSettlementState> {
  const t = await dictionary();
  const error = (message: string) => ({ status: "error", message }) as const;
  const refusal = await accountRefusal(formData, t);
  if (refusal !== null) {
    return error(refusal === "unnamed" ? t.returnGuard.reloadRequired : refusal.message);
  }
  const target: RefundTarget = {
    orderId: field(formData, "orderId"),
    paymentIntentId: field(formData, "paymentIntentId"),
    refundId: field(formData, "refundId"),
  };
  if (Object.values(target).some((id) => id === "")) return error(t.returnGuard.reloadRequired);

  const sending = send(target);
  if (sending === "invalid") return error(t.formErrors.invalid);
  let result: MutationResult<RefundSettlementAnswer> | null;
  try {
    result = await sending;
  } catch {
    result = null;
  }
  // it may have been settled whatever the answer was
  revalidatePath("/orders");
  revalidatePath(`/orders/${target.orderId}`);
  revalidatePath(`/orders/${target.orderId}/returns`);
  if (result === null || result.outcome === "error") return error(t.refundState.lost);
  if (result.outcome === "ok") {
    const { refundId, state, settledBy } = result.data;
    return { status: "settled", refundId, state, settledBy };
  }
  if (result.outcome === "conflict") {
    const known = result.code === "REFUND_NOT_SETTLEABLE";
    return error(known ? t.refundState.notSettleable : t.refundState.lost);
  }
  const said = toFormState(result, t.formErrors);
  return error(said.status === "error" ? said.message : t.refundState.lost);
}

export async function checkRefundAction(
  _previous: RefundSettlementState,
  formData: FormData,
): Promise<RefundSettlementState> {
  return perform(formData, ({ paymentIntentId, refundId }) =>
    checkRefund(paymentIntentId, refundId, newIdempotencyKey()),
  );
}

export async function settleRefundAction(
  _previous: RefundSettlementState,
  formData: FormData,
): Promise<RefundSettlementState> {
  const outcome = field(formData, "outcome");
  const note = field(formData, "note").trim();
  return perform(formData, ({ paymentIntentId, refundId }) =>
    (outcome === "paid" || outcome === "not_paid") &&
    note.length > 0 &&
    note.length <= REFUND_NOTE_MAX
      ? settleRefund(paymentIntentId, refundId, { outcome, note }, newIdempotencyKey())
      : "invalid",
  );
}

const refundLines = listOf(
  shape({
    orderItemId: uuid,
    from: oneOf(...REFUND_LINE_SOURCES),
    quantity: positive,
    restockItemId: optional(uuid),
  }),
);

function parsed(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/** What the page posted, or `null`: nothing that is not exactly a refund is sent. */
function refundBody(formData: FormData): RefundUnitsBody | null {
  const whole = (name: string) =>
    /^\d{1,15}$/.test(field(formData, name)) ? Number(field(formData, name)) : null;
  const attemptId = field(formData, "attemptId");
  const amountMinor = whole("amountMinor");
  const shippingMinor = whole("shippingMinor");
  const currency = field(formData, "currency");
  const lines = parsed(field(formData, "lines"));
  const reason = field(formData, "reason").trim();
  const notify = field(formData, "notifyCustomer");
  if (
    !uuid(attemptId) ||
    !positive(amountMinor) ||
    !count(shippingMinor) ||
    !filled(currency) ||
    !refundLines(lines) ||
    reason.length > REFUND_REASON_MAX ||
    (notify !== "true" && notify !== "false")
  ) {
    return null;
  }
  return {
    attemptId,
    amountMinor: amountMinor as number,
    currency,
    shippingMinor: shippingMinor as number,
    lines: lines as readonly RefundIntentLine[],
    ...(reason === "" ? {} : { reason }),
    notifyCustomer: notify === "true",
  };
}

/** Refunds the units, shipping or amount that were confirmed on the refund page. */
export async function refundUnitsAction(
  _previous: RefundActionState,
  formData: FormData,
): Promise<RefundActionState> {
  const t = await dictionary();
  const orderId = field(formData, "orderId");
  const body = refundBody(formData);
  if (orderId === "" || body === null) {
    return { ...refundUnknown(t.formErrors.invalid), kind: "input", sent: false };
  }
  const refusal = await accountRefusal(formData, t);
  if (refusal === "unnamed") {
    return { ...refundUnknown(t.returnGuard.reloadRequired), kind: "reload", sent: false };
  }
  if (refusal !== null) return refusal;

  const result = await refundOrderUnits(orderId, body).catch(() => null);
  // the order had been read: only the route itself can be missing, and then nothing was refunded
  const answer: RefundActionState =
    result?.outcome === "not_found"
      ? { ...refundUnknown(t.refundPage.outdated), kind: "refused", pending: "clear_if_new" }
      : refundResultState(result, t);
  revalidatePath("/orders");
  revalidatePath(`/orders/${orderId}`);
  revalidatePath(`/orders/${orderId}/returns`);
  // after a success the page is being left; otherwise its limits are read again under what was typed
  if (answer.status !== "success") revalidatePath(`/orders/${orderId}/refund`);
  return answer;
}
