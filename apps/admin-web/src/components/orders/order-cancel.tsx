"use client";

import { startTransition, useActionState, useId, useRef, useState, type ReactNode } from "react";
import { Button, Label } from "@platform/ui";
import { cancelOrderAction } from "@/app/orders/cancel-actions";
import { CheckboxRow, NativeSelect } from "@/components/products/editor/field";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import {
  CANCEL_NOTE_MAX,
  CANCEL_REASONS,
  type CancelledRefund,
  type CancelMoney,
  type CancelRefundChoice,
  type OrderCancelFacts,
  type OrderCancelState,
} from "@/lib/orders/cancel";
import { refundUnknown } from "@/lib/orders/refund-state";
import { paymentMethodLabel } from "@/lib/payment-method-label";
import { PAGE_PRINCIPAL_FIELD, PAGE_TENANT_FIELD } from "@/lib/returns/page-account";
import type { Dictionary } from "@/messages/en";
import { fill } from "./refund/refund-field";
import { ConfirmDialog } from "./returns/confirm-dialog";
import type { ReturnIdentity } from "./returns/operation-types";
import { useConfirm } from "./returns/use-confirm";
import { useRefundAttempt } from "./use-refund-attempt";

interface Draft {
  readonly reason: string;
  readonly note: string;
  readonly refundNow: boolean;
  readonly notify: boolean;
}
const EMPTY: Draft = { reason: "", note: "", refundNow: true, notify: true };

function refundChoice(money: CancelMoney, refundNow: boolean): CancelRefundChoice {
  switch (money.kind) {
    case "choose":
      return refundNow ? "now" : "later";
    // staff are told that no money is involved; the API refuses if that is no longer so
    case "none":
    case "nothing_left":
      return "none";
    default:
      return "later";
  }
}

/**
 * Wave 3b-3 — Shopify's "Cancel order": a reason, a staff note, the money now or later, and whether the customer is
 * told. It owns the one request and says what came of it OUTSIDE the menu its button is in: the button goes with the
 * order's new status, the answer does not. `children` draws the menu around the button.
 *
 * One order is cancelled once, so every press of a tab is the same attempt, whatever was typed: after a lost answer it
 * finishes the first one, and its refund cannot be paid twice.
 */
export function OrderCancel({
  orderId,
  facts,
  identity,
  locale,
  onAsk,
  onClosed,
  t,
  children,
}: {
  readonly orderId: string;
  readonly facts: OrderCancelFacts;
  readonly identity: ReturnIdentity;
  readonly locale: Locale;
  readonly onAsk: () => void;
  /** Where focus goes once the dialog is gone. */
  readonly onClosed: () => void;
  readonly t: Dictionary;
  readonly children: (button: ReactNode) => ReactNode;
}) {
  const k = t.orderCancel;
  const { money, currency, provider } = facts;
  const id = useId();
  const locked = useRef(false);
  const attempts = useRefundAttempt({ orderId, identity, operation: "order-cancel" });
  const [draft, setDraft] = useState(EMPTY);
  const type = (change: Partial<Draft>) => setDraft((before) => ({ ...before, ...change }));
  const [state, dispatch, busy] = useActionState(
    async (previous: OrderCancelState, data: FormData): Promise<OrderCancelState> => {
      try {
        const attempt = await attempts.begin(null);
        data.set("attemptId", attempt.id);
        let answer: OrderCancelState;
        try {
          answer = await cancelOrderAction(previous, data);
        } catch {
          answer = refundUnknown(k.lost);
        }
        attempt.settle(answer.status === "cancelled" ? { status: "success" } : answer);
        return answer;
      } finally {
        locked.current = false;
      }
    },
    { status: "idle" },
  );
  const refund = refundChoice(money, draft.refundNow);
  const confirm = useConfirm<Draft>({
    now: facts.allowed
      ? {
          basis: JSON.stringify([money, facts.shippedUnpaid, provider]),
          mode: "first",
          payload: draft,
        }
      : null,
    over: !facts.allowed,
    busy,
    succeeded: !busy && state.status === "cancelled",
  });

  const send = ({ reason, note, notify }: Draft) => {
    if (locked.current) return;
    locked.current = true;
    const data = new FormData();
    data.set("orderId", orderId);
    data.set("reason", reason);
    data.set("note", note);
    data.set("notifyCustomer", String(notify));
    data.set("refund", refund);
    if (refund === "now" && money.kind === "choose") {
      data.set("expectedRefundMinor", String(money.balanceMinor));
    }
    data.set(PAGE_TENANT_FIELD, identity.tenantId ?? "");
    data.set(PAGE_PRINCIPAL_FIELD, identity.principalId ?? "");
    startTransition(() => dispatch(data));
  };

  const blocked = { shipped: k.blockedShipped, label: k.blockedLabel }[facts.blockedBy ?? ""];
  const button =
    facts.allowed || blocked !== undefined ? (
      <>
        <Button
          type="button"
          variant="ghost"
          className="text-destructive w-full justify-start"
          disabled={!facts.allowed}
          aria-disabled={busy || undefined}
          aria-describedby={blocked === undefined ? undefined : `${id}-blocked`}
          onClick={() => {
            if (busy) return;
            setDraft(EMPTY);
            confirm.ask();
            onAsk();
          }}
        >
          {busy ? t.orderPage.cancellingOrder : t.orderPage.cancelOrder}
        </Button>
        {blocked !== undefined && (
          <p id={`${id}-blocked`} className="text-muted-foreground max-w-64 px-3 pb-1 text-xs">
            {blocked}
          </p>
        )}
      </>
    ) : null;

  const failure = !busy && state.status === "error" ? state.message : null;
  const refusal = confirm.ticket?.sent ? failure : null;
  const said = !busy && state.status === "cancelled" ? doneText(state.refund, locale, t) : "";
  const how =
    provider === "cod"
      ? t.orderPage.confirmRefundCash
      : provider === "manual"
        ? t.orderPage.confirmRefundManual
        : fill(k.onlineRefund, { provider: paymentMethodLabel(provider, t) });

  return (
    <div className="flex flex-col items-end gap-1">
      {children(button)}
      <p role="status" className={said === "" ? "sr-only" : "max-w-xs text-sm font-medium"}>
        {said}
      </p>
      {failure !== null && confirm.ticket === null && (
        <p role="alert" className="text-destructive max-w-xs text-sm">
          {failure}
        </p>
      )}
      <ConfirmDialog
        open={confirm.ticket !== null}
        onClose={confirm.close}
        onClosed={onClosed}
        title={k.title}
        description={k.description}
        cancelLabel={k.keep}
        confirmLabel={busy ? t.orderPage.cancellingOrder : t.orderPage.cancelOrder}
        pending={busy}
        disabled={busy || draft.reason === "" || !confirm.stands}
        refusal={refusal}
        onConfirm={() => confirm.confirm(send)}
      >
        {facts.shippedUnpaid && (
          <p role="note" className="text-sm">
            {k.shippedUnpaid}
          </p>
        )}
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-reason`}>{k.reason}</Label>
          <NativeSelect
            id={`${id}-reason`}
            required
            value={draft.reason}
            onChange={(event) => type({ reason: event.target.value })}
          >
            <option value="" disabled>
              {k.chooseReason}
            </option>
            {CANCEL_REASONS.map((reason) => (
              <option key={reason} value={reason}>
                {k.reasons[reason]}
              </option>
            ))}
          </NativeSelect>
        </div>
        {money.kind === "choose" ? (
          <fieldset className="flex flex-col gap-2">
            <legend className="mb-2 text-sm font-medium">{k.money}</legend>
            {(["now", "later"] as const).map((choice) => (
              <label key={choice} className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name={`${id}-refund`}
                  className="accent-primary size-4"
                  checked={refund === choice}
                  onChange={() => type({ refundNow: choice === "now" })}
                />
                {choice === "later"
                  ? k.later
                  : fill(k.now, { amount: formatCurrency(locale, money.balanceMinor, currency) })}
              </label>
            ))}
            {refund === "now" && <p className="text-muted-foreground text-xs">{how}</p>}
          </fieldset>
        ) : (
          <p className="text-sm">
            {
              {
                none: k.moneyNone,
                nothing_left: k.moneyNothingLeft,
                unconfirmed: k.moneyUnconfirmed,
                unlinked: k.moneyUnlinked,
              }[money.kind]
            }
          </p>
        )}
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-note`}>{k.note}</Label>
          <textarea
            id={`${id}-note`}
            rows={2}
            maxLength={CANCEL_NOTE_MAX}
            value={draft.note}
            aria-describedby={`${id}-note-hint`}
            onChange={(event) => type({ note: event.target.value })}
            className="border-input bg-card text-foreground rounded-xl border px-3.5 py-2 text-sm"
          />
          <p id={`${id}-note-hint`} className="text-muted-foreground text-xs">
            {t.refundPage.reasonHint}
          </p>
        </div>
        <CheckboxRow
          label={k.notify}
          checked={draft.notify}
          onChange={(event) => type({ notify: event.target.checked })}
        />
      </ConfirmDialog>
    </div>
  );
}

function doneText(refund: CancelledRefund, locale: Locale, t: Dictionary): string {
  const k = t.orderCancel;
  const { state, amountMinor, currency } = refund;
  switch (state) {
    case "none":
      return k.done;
    case "later":
      return k.doneLater;
    case "refused":
      return k.doneRefused;
    case "unconfirmed":
      return k.doneUnconfirmed;
    case "refunded":
      return amountMinor === undefined || currency === undefined
        ? k.done
        : fill(k.doneRefunded, { amount: formatCurrency(locale, amountMinor, currency) });
  }
}
