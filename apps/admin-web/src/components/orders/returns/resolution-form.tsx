"use client";

import { useId, useRef, useState, type FormEvent } from "react";
import { Button, Input, Label } from "@platform/ui";
import { resolveReturnAction } from "@/app/orders/[orderId]/returns/actions";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { toMinorUnits } from "@/lib/products/money";
import { RESOLUTION_OUTCOMES, type ResolutionOutcomeValue } from "@/lib/returns/list-dto";
import { wholeNumber } from "@/lib/returns/whole-number";
import { AcceptDialog } from "./accept-dialog";
import { OperationShell } from "./operation-shell";
import { canPress, formShown, returnIntent, type ReturnFormProps } from "./return-form";
import { useConfirm } from "./use-confirm";
import { useReturnOperation, type ReturnIntent } from "./use-return-operation";

/**
 * "1,250.75" is money; "10,50" is not: read as grouping it would be a hundred times what was meant, so a separator that
 * does not group thousands is refused and typed again.
 */
const DIGIT = "[0-9٠-٩]";
const GROUPED = new RegExp(`^${DIGIT}{1,3}(?:[,٬ ]${DIGIT}{3})+(?:[.٫]${DIGIT}+)?$`);
function typedMinor(typed: string, currency: string): number | null {
  const text = typed.trim();
  return /[,٬ ]/.test(text) && !GROUPED.test(text) ? null : toMinorUnits(text, currency);
}

const outcomeOf = (intent: ReturnIntent) => intent.fields.find(([name]) => name === "outcome")?.[1];

/**
 * items_accepted -> a recorded decision: replacement, repair, or a refund for whoever may refund, on the first send and
 * on any resend. The amount is typed as money in the order's currency. Every send is confirmed. A refund is a decision
 * only: the money is Payments', and a lost or refused answer is never sent again without a press.
 */
export function ResolutionForm(
  props: ReturnFormProps & {
    /** The ORDER's currency: shown, never typed. */
    readonly currency: string;
    readonly canRefund: boolean;
    readonly locale: Locale;
    /** This return is no longer in the readable list: nothing stored of it is stated. */
    readonly gone: boolean;
  },
) {
  const { orderId, returnRequest, identity, permitted, fresh, headingId, panelHost, t } = props;
  const { currency, canRefund, locale, gone } = props;
  const copy = t.returnResolution;
  const life = t.returnLifecycle;
  const [outcome, setOutcome] = useState<ResolutionOutcomeValue | "">("");
  const [typed, setTyped] = useState("");
  const [wrong, setWrong] = useState<"outcome" | "amount" | null>(null);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  // a role that dropped takes the choice with it
  if (outcome === "refund" && !canRefund) setOutcome("");
  const handle = useReturnOperation({
    operation: "resolution",
    identity,
    orderId,
    returnId: returnRequest.id,
    version: returnRequest.version,
    allowed: permitted && fresh,
    action: resolveReturnAction,
    once: true,
    lostText: (intent) =>
      outcomeOf(intent) === "refund" ? t.returnGuard.refundCheckPayments : null,
    t,
    successText: (_result, sent) => {
      const kind = outcomeOf(sent);
      if (kind === "refund") return copy.refundDone;
      return kind === "replacement" ? copy.replacementDone : copy.repairDone;
    },
    onSuccess: () => {
      setOutcome("");
      setTyped("");
    },
    permits: (intent) => canRefund || outcomeOf(intent) !== "refund",
  });
  const eligible =
    fresh && returnRequest.status === "items_accepted" && returnRequest.refundOutcome === null;
  const visible = formShown(permitted, eligible, handle);
  const parsed = outcome === "refund" ? typedMinor(typed, currency) : null;
  // the action's own limit, so nothing is confirmed that it would then refuse
  const minor = parsed === null ? null : wholeNumber(String(parsed));
  const complete = outcome !== "" && (outcome !== "refund" || minor !== null);
  const sendable = canPress(eligible, handle) && complete;
  const state = handle.notice?.state;
  const stored = state?.status === "error" ? state.decision : undefined;
  // an amount the API refused stays marked until it or the outcome is edited, or something is sent again
  const [refused, setRefused] = useState<{ answer: typeof state; text: string } | null>(null);
  const [seen, setSeen] = useState(state);
  if (state !== seen) {
    setSeen(state);
    if (state?.status === "error" && state.fieldErrors["amountMinor"] !== undefined) {
      setRefused({ answer: state, text: handle.notice!.text });
    }
  }
  /** The sentence is on screen once: in the notice while that is this answer's, else at the field. */
  const inNotice = refused !== null && refused.answer === state;
  const refusedId = `${id}-refused`;
  const names = {
    refund: life.resolutionOutcomeRefund,
    replacement: life.resolutionOutcomeReplacement,
    repair: life.resolutionOutcomeRepair,
  };
  /** What a press would have confirmed: exactly what would be posted, and in which words. */
  const asked = () => {
    if (!sendable) return null;
    const mode = handle.unsettled === null ? "first" : "resend";
    const intent = returnIntent("resolution", returnRequest, [
      ["outcome", outcome],
      ...(minor === null
        ? []
        : ([
            ["amountMinor", String(minor)],
            ["currency", currency],
          ] as const)),
    ]);
    const said =
      minor === null
        ? names[outcome]
        : copy.summaryRefund.replace("{amount}", formatCurrency(locale, minor, currency));
    return {
      mode,
      basis: JSON.stringify([mode, handle.unsettled?.observed, returnRequest.id, intent.fields]),
      payload: { intent, said, refund: outcome === "refund" },
    } as const;
  };
  const confirmer = useConfirm({
    now: asked(),
    over: !permitted || handle.finished,
    busy: handle.busy,
    succeeded: handle.notice?.tone === "success",
  });
  const ticket = confirmer.ticket;
  const resending = ticket?.mode === "resend";

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canPress(eligible, handle)) return;
    const bad = outcome === "" ? "outcome" : complete ? null : "amount";
    setWrong(bad);
    if (bad === null) confirmer.ask();
    else document.getElementById(`${id}-${bad}`)?.focus();
  };

  const outcomes = RESOLUTION_OUTCOMES.filter((value) => value !== "refund" || canRefund);
  const label = handle.busy
    ? life.resolving
    : handle.recovering
      ? t.returnOps.sendAgain
      : life.resolve;
  const errorId = `${id}-error`;

  return (
    <OperationShell
      operation="resolution"
      handle={handle}
      t={t}
      headingId={headingId}
      panelHost={panelHost}
      eligible={eligible}
      visible={visible}
      reenterHint={t.returnOps.reenter}
      noticeId={inNotice ? refusedId : undefined}
      recoveryExtra={
        // a restored attempt says nothing of what it was: nothing of it is stored but its key. An answer to an attempt
        // speaks for it; a press that sent nothing does not
        handle.notice?.state.status === "error" ? null : <p>{copy.ifRefund}</p>
      }
      notice={
        !gone &&
        stored !== undefined &&
        stored.amountMinor !== null &&
        stored.currency !== null && (
          <span>
            {copy.storedAmount.replace(
              "{amount}",
              formatCurrency(locale, stored.amountMinor, stored.currency),
            )}
          </span>
        )
      }
      overlay={
        <AcceptDialog
          opener={trigger}
          open={ticket !== null}
          onClose={confirmer.close}
          title={resending ? copy.resendTitle : copy.confirmTitle}
          description={ticket?.payload.refund ? copy.confirmRefund : copy.confirmOther}
          cancelLabel={t.returnOps.cancel}
          confirmLabel={
            handle.busy ? life.resolving : resending ? t.returnOps.sendAgain : copy.confirm
          }
          pending={handle.busy}
          disabled={!confirmer.stands}
          refusal={handle.notice?.tone === "error" ? handle.notice.text : null}
          onConfirm={() =>
            confirmer.confirm(({ intent }) => {
              setRefused(null);
              handle.submit(intent);
            })
          }
        >
          <p className="text-sm font-medium">{ticket?.payload.said}</p>
        </AcceptDialog>
      }
    >
      <form noValidate onSubmit={submit} className="flex flex-col gap-2">
        <p className="text-sm font-medium">{copy.title}</p>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-outcome`} className="text-muted-foreground text-xs">
            {life.resolutionOutcomeLabel}
          </Label>
          <select
            id={`${id}-outcome`}
            value={outcome}
            disabled={handle.busy}
            aria-invalid={wrong === "outcome" || undefined}
            aria-describedby={wrong === "outcome" ? errorId : undefined}
            className="border-input bg-card text-foreground hover:border-foreground/40 duration-(--duration-fast) h-9 self-start rounded-xl border px-3.5 text-sm transition-colors ease-out"
            onChange={(event) => {
              setOutcome(event.target.value as ResolutionOutcomeValue | "");
              setWrong(null);
              setRefused(null);
            }}
          >
            <option value="">{t.returnAccept.choose}</option>
            {outcomes.map((value) => (
              <option key={value} value={value}>
                {names[value]}
              </option>
            ))}
          </select>
        </div>
        {outcome === "refund" && (
          <div className="flex flex-col gap-1">
            <Label htmlFor={`${id}-amount`} className="text-muted-foreground text-xs">
              {copy.amountLabel}
            </Label>
            <div className="flex items-center gap-2">
              <Input
                id={`${id}-amount`}
                inputMode="decimal"
                className="w-32"
                value={typed}
                disabled={handle.busy}
                aria-invalid={wrong === "amount" || refused !== null || undefined}
                aria-describedby={[
                  `${id}-currency`,
                  ...(wrong === "amount" ? [errorId] : refused !== null ? [refusedId] : []),
                ].join(" ")}
                onChange={(event) => {
                  setTyped(event.target.value);
                  setWrong(null);
                  setRefused(null);
                }}
              />
              <span id={`${id}-currency`} className="text-muted-foreground text-sm">
                <bdi dir="ltr">{currency}</bdi>
              </span>
            </div>
          </div>
        )}
        {refused !== null && !inNotice && wrong === null && (
          <p id={refusedId} className="text-destructive text-xs">
            {refused.text}
          </p>
        )}
        {wrong !== null && (
          <p id={errorId} className="text-destructive text-xs">
            {wrong === "outcome"
              ? copy.errorOutcome
              : copy.errorAmount.replace("{currency}", currency)}
          </p>
        )}
        <Button
          ref={trigger}
          type="submit"
          size="sm"
          className="self-start aria-disabled:opacity-50"
          disabled={!canPress(eligible, handle) && !handle.busy}
          aria-disabled={handle.busy || undefined}
        >
          {label}
        </Button>
      </form>
    </OperationShell>
  );
}
