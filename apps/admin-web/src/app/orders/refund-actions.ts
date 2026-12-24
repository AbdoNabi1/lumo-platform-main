"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { newIdempotencyKey, toFormState } from "@/lib/api/mutation";
import type { MutationResult } from "@/lib/api/client";
import { checkRefund, settleRefund } from "@/lib/api/payments";
import { DEFAULT_LOCALE, dictionaryFor, isLocale, LOCALE_COOKIE } from "@/lib/i18n";
import type { RefundSettlementAnswer } from "@/lib/orders/refund-answer";
import { REFUND_NOTE_MAX, type RefundSettlementState } from "@/lib/orders/refund-settlement";
import { accountRefusal } from "@/lib/returns/account-guard";
import type { Dictionary } from "@/messages/en";

/**
 * Wave 3b-2a — the two ways out of an unconfirmed refund: ask the provider again, or say what the provider's dashboard
 * shows. Neither sends money. Both name the refund the page showed, and act only for the account that read it.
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
