"use client";

import { startTransition, useActionState, useEffect, useId, useRef, useState } from "react";
import { AlertTriangleIcon } from "lucide-react";
import { Button, Card, CardContent, CardHeader, CardTitle, Label } from "@platform/ui";
import { checkRefundAction, settleRefundAction } from "@/app/orders/refund-actions";
import { formatCurrency, formatLongDate } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { UnconfirmedRefundDto } from "@/lib/orders/refund-answer";
import { REFUND_NOTE_MAX, type RefundSettlementState } from "@/lib/orders/refund-settlement";
import { paymentMethodLabel } from "@/lib/payment-method-label";
import { PAGE_PRINCIPAL_FIELD, PAGE_TENANT_FIELD } from "@/lib/returns/page-account";
import type { Dictionary } from "@/messages/en";
import { focusIfLost, ORDER_TITLE_ID, UNCONFIRMED_REFUND_TITLE_ID } from "./order-focus";
import { ConfirmDialog } from "./returns/confirm-dialog";
import { DialogSlotContext } from "./returns/dialog-slot";
import type { ReturnIdentity } from "./returns/operation-types";
import { sentence } from "./returns/sentence";
import { useConfirm } from "./returns/use-confirm";
import { forgetRefundAttempt } from "./use-refund-attempt";

type SettleOutcome = "paid" | "not_paid";
interface Settlement {
  readonly refundId: string;
  readonly outcome: SettleOutcome;
  readonly note: string;
}

/** The provider itself, whose dashboard staff look at; not how the customer paid ("Card (Paymob)"). */
function providerName(provider: string, t: Dictionary): string {
  const names: Readonly<Record<string, string>> = { paymob: "Paymob", stripe: "Stripe" };
  return names[provider] ?? paymentMethodLabel(provider, t);
}

const fill = (template: string, values: Readonly<Record<string, string>>) =>
  template.replace(/\{(\w+)\}/g, (slot, name: string) => values[name] ?? slot);

/**
 * Wave 3b-2a — a refund that was sent and whose end nobody knows: what it is, and the two ways out (ask the provider
 * again, or say what its dashboard shows). Mounted on every order, because what was found must outlive the card: the
 * refund is gone from the order the moment it is settled.
 */
export function UnconfirmedRefundSlot({
  orderId,
  paymentIntentId,
  refund,
  refundedMinor,
  canSettle,
  identity,
  locale,
  timeZone,
  t,
}: {
  readonly orderId: string;
  readonly paymentIntentId: string | null;
  readonly refund?: UnconfirmedRefundDto | undefined;
  /** What the order's paid refunds come to; an older API does not say. */
  readonly refundedMinor?: number | undefined;
  /** `payments:refund` (admin). */
  readonly canSettle: boolean;
  readonly identity: ReturnIdentity;
  readonly locale: Locale;
  readonly timeZone?: string;
  readonly t: Dictionary;
}) {
  const k = t.refundState;
  const dialogSlot = useRef<string | null>(null);
  const locked = useRef(false);
  const [state, dispatch, busy] = useActionState(
    async (previous: RefundSettlementState, data: FormData): Promise<RefundSettlementState> => {
      const action = data.has("outcome") ? settleRefundAction : checkRefundAction;
      try {
        const answer = await action(previous, data);
        if (answer.status === "settled" && answer.state !== "unconfirmed") {
          await forgetRefundAttempt(orderId, identity);
        }
        return answer;
      } catch {
        return { status: "error", message: k.lost };
      } finally {
        locked.current = false;
      }
    },
    { status: "idle" },
  );
  /** Whether the last press was a settlement: only then is a provider's answer news. */
  const [settling, setSettling] = useState(false);
  const [refundedThen, setRefundedThen] = useState(refundedMinor);

  const send = (refundId: string, settlement?: Settlement) => {
    if (locked.current || paymentIntentId === null) return;
    locked.current = true;
    setSettling(settlement !== undefined);
    setRefundedThen(refundedMinor);
    const data = new FormData();
    data.set("orderId", orderId);
    data.set("paymentIntentId", paymentIntentId);
    data.set("refundId", refundId);
    data.set(PAGE_TENANT_FIELD, identity.tenantId ?? "");
    data.set(PAGE_PRINCIPAL_FIELD, identity.principalId ?? "");
    if (settlement !== undefined) {
      data.set("outcome", settlement.outcome);
      data.set("note", settlement.note);
    }
    startTransition(() => dispatch(data));
  };

  // the card came or went: whoever had the focus on what it replaced, or on it, is not left on nothing
  const shown = refund?.refundId;
  const before = useRef(shown);
  useEffect(() => {
    if (before.current === shown) return;
    before.current = shown;
    focusIfLost(shown === undefined ? ORDER_TITLE_ID : UNCONFIRMED_REFUND_TITLE_ID);
  }, [shown]);

  const provider = refund === undefined ? "" : providerName(refund.provider, t);
  // kept from the card that was answered: the provider's name is still needed once the refund is gone
  const [named, setNamed] = useState(provider);
  if (provider !== "" && provider !== named) setNamed(provider);

  const found = () => {
    // an answer about an earlier refund says nothing about the one on screen
    if (busy || state.status !== "settled") return "";
    if (refund !== undefined && refund.refundId !== state.refundId) return "";
    // a later refund was paid: "not paid" beside it would be read as being about that one
    if (state.state === "refused" && refundedMinor !== refundedThen) return "";
    const said = {
      completed: k.confirmedPaid,
      refused: k.confirmedNotPaid,
      unconfirmed: k.still,
    }[state.state];
    return settling && state.settledBy === "provider"
      ? `${said} ${fill(k.providerAnswered, { provider: named })}`
      : said;
  };
  const text = found();
  const failure = !busy && state.status === "error" ? state.message : null;

  const amount =
    refund === undefined ? "" : formatCurrency(locale, refund.amountMinor, refund.currency);
  const date = refund === undefined ? "" : formatLongDate(locale, refund.sentAt, timeZone);
  const settle = { refund, provider, amount, busy, state, failure, t } as const;

  return (
    <DialogSlotContext.Provider value={dialogSlot}>
      <div className="contents">
        <p role="status" className={text === "" ? "sr-only" : "text-sm font-medium"}>
          {text}
        </p>
        {refund !== undefined && (
          <Card role="region" aria-labelledby={UNCONFIRMED_REFUND_TITLE_ID}>
            <CardHeader>
              <CardTitle
                as="h2"
                id={UNCONFIRMED_REFUND_TITLE_ID}
                tabIndex={-1}
                className="flex items-center gap-2"
              >
                <AlertTriangleIcon aria-hidden="true" className="text-warning size-5 shrink-0" />
                {k.title}
              </CardTitle>
            </CardHeader>
            <CardContent className="flex flex-col gap-3">
              <p className="text-sm">
                {sentence(k.body, {
                  amount: <bdi className="tabular-nums">{amount}</bdi>,
                  provider: <bdi>{provider}</bdi>,
                  date: <time dateTime={refund.sentAt}>{date}</time>,
                })}
              </p>
              {!canSettle && <p className="text-muted-foreground text-sm">{k.adminOnly}</p>}
              {canSettle && !refund.canSettle && (
                <p className="text-muted-foreground text-sm">{k.adminLater}</p>
              )}
              {failure !== null && (
                <p role="alert" className="text-destructive text-sm">
                  {failure}
                </p>
              )}
              {canSettle && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    aria-disabled={busy || undefined}
                    className="aria-disabled:opacity-50"
                    onClick={() => send(refund.refundId)}
                  >
                    {busy && !settling ? k.checking : k.checkAgain}
                  </Button>
                  <SettleButton outcome="paid" {...settle} onSettle={send} />
                  <SettleButton outcome="not_paid" {...settle} onSettle={send} />
                </div>
              )}
            </CardContent>
          </Card>
        )}
      </div>
    </DialogSlotContext.Provider>
  );
}

/** One of the two answers staff can give, behind its confirm: it needs a note, and it is about the refund it opened on. */
function SettleButton({
  outcome,
  refund,
  provider,
  amount,
  busy,
  state,
  failure,
  onSettle,
  t,
}: {
  readonly outcome: SettleOutcome;
  readonly refund: UnconfirmedRefundDto | undefined;
  readonly provider: string;
  readonly amount: string;
  readonly busy: boolean;
  readonly state: RefundSettlementState;
  readonly failure: string | null;
  readonly onSettle: (refundId: string, settlement: Settlement) => void;
  readonly t: Dictionary;
}) {
  const k = t.refundState;
  const paid = outcome === "paid";
  const label = paid ? k.paid : k.notPaid;
  const noteId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [note, setNote] = useState("");
  const offered = refund?.canSettle === true;
  const confirm = useConfirm<Settlement>({
    now: offered
      ? {
          basis: refund.refundId,
          mode: "first",
          payload: { refundId: refund.refundId, outcome, note: note.trim() },
        }
      : null,
    over: !offered,
    busy,
    succeeded: !busy && state.status === "settled",
  });
  if (!offered) return null;

  return (
    <>
      <Button
        ref={trigger}
        type="button"
        size="sm"
        variant="outline"
        aria-disabled={busy || undefined}
        className="aria-disabled:opacity-50"
        onClick={() => {
          if (busy) return;
          setNote("");
          confirm.ask();
        }}
      >
        {label}
      </Button>
      <ConfirmDialog
        open={confirm.ticket !== null}
        onClose={confirm.close}
        onClosed={() => {
          if (trigger.current?.isConnected) trigger.current.focus();
          else focusIfLost(ORDER_TITLE_ID);
        }}
        title={paid ? k.paidTitle : k.notPaidTitle}
        description={fill(paid ? k.paidWarning : k.notPaidWarning, { provider, amount })}
        cancelLabel={k.cancel}
        confirmLabel={label}
        pending={busy}
        disabled={busy || note.trim() === "" || !confirm.stands}
        refusal={confirm.ticket?.sent ? failure : null}
        onConfirm={() => confirm.confirm((payload) => onSettle(payload.refundId, payload))}
      >
        <div className="flex flex-col gap-1">
          <Label htmlFor={noteId}>{k.noteLabel}</Label>
          <textarea
            id={noteId}
            required
            maxLength={REFUND_NOTE_MAX}
            rows={3}
            value={note}
            onChange={(event) => setNote(event.target.value)}
            className="border-input bg-card text-foreground rounded-xl border px-3.5 py-2 text-sm"
          />
        </div>
      </ConfirmDialog>
    </>
  );
}
