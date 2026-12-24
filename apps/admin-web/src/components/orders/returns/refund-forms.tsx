"use client";

import { useId, useRef, useState, type ReactNode } from "react";
import { Button, Label } from "@platform/ui";
import {
  closeWithoutRefundAction,
  finishRefundAction,
} from "@/app/orders/[orderId]/returns/actions";
import type { ReturnV2Dto } from "@/lib/returns/list-dto";
import type { ReturnOperation } from "@/lib/returns/pending-operation";
import { AcceptDialog } from "./accept-dialog";
import type { ReturnAction } from "./operation-types";
import { OperationShell } from "./operation-shell";
import { canPress, formShown, noteField, returnIntent, type ReturnFormProps } from "./return-form";
import { useConfirm } from "./use-confirm";
import { useReturnOperation } from "./use-return-operation";

const NOTE_MAX = 500;

/** Decided as a refund, still open, and Payments said that it is not paid. An older API says nothing: `false`. */
export function refundOutstanding({ status, refundSettlement }: ReturnV2Dto): boolean {
  return (
    status === "refund_requested" &&
    refundSettlement !== undefined &&
    refundSettlement !== "completed"
  );
}

/** Nothing of the refund is on its way: only then may the return be closed without it. */
export function closableWithoutRefund(returnRequest: ReturnV2Dto): boolean {
  return refundOutstanding(returnRequest) && returnRequest.refundSettlement !== "unconfirmed";
}

/** One button behind one confirm, with a note where one is needed. */
function ConfirmedForm({
  operation,
  action,
  offered,
  copy,
  noteWhen,
  children,
  ...props
}: ReturnFormProps & {
  readonly operation: ReturnOperation;
  readonly action: ReturnAction;
  readonly offered: boolean;
  readonly copy: {
    readonly label: string;
    readonly busy: string;
    readonly title: string;
    readonly warning: string;
    readonly note: string;
    readonly done: string;
  };
  /** Whether a note is needed, given the code of the last refusal. */
  readonly noteWhen: (refusal: string | undefined) => boolean;
  /** More to read before confirming. */
  readonly children?: ReactNode;
}) {
  const { orderId, returnRequest, identity, permitted, fresh, headingId, panelHost, t } = props;
  const [note, setNote] = useState("");
  const noteId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const handle = useReturnOperation({
    operation,
    identity,
    orderId,
    returnId: returnRequest.id,
    version: returnRequest.version,
    allowed: permitted && fresh,
    action,
    // the money may have moved: "nothing is confirmed" is not enough to say
    lostText: () => t.refundState.lost,
    t,
    successText: () => copy.done,
    onSuccess: () => setNote(""),
  });
  const eligible = fresh && offered;
  const sendable = permitted && canPress(eligible, handle);
  const state = handle.notice?.state;
  const refusal = state?.status === "error" ? state.code : undefined;
  // once asked for, it stays: the refusal that asked is gone the moment the next one is sent
  const [asked, setAsked] = useState(false);
  if (noteWhen(refusal) && !asked) setAsked(true);
  const written = note.trim();
  const mode = handle.unsettled === null ? "first" : "resend";
  const confirmer = useConfirm({
    now: sendable
      ? {
          mode,
          basis: JSON.stringify([mode, returnRequest.id, returnRequest.version]),
          payload: returnIntent(operation, returnRequest, asked ? noteField(note) : []),
        }
      : null,
    over: !permitted || (!offered && !handle.recovering && !handle.busy),
    busy: handle.busy,
    succeeded: handle.notice?.tone === "success",
  });

  return (
    <OperationShell
      operation={operation}
      handle={handle}
      t={t}
      headingId={headingId}
      panelHost={panelHost}
      eligible={eligible}
      visible={formShown(permitted, eligible, handle)}
      reenterHint={asked ? t.returnOps.reenter : undefined}
      overlay={
        <AcceptDialog
          opener={trigger}
          open={confirmer.ticket !== null}
          onClose={confirmer.close}
          title={copy.title}
          description={copy.warning}
          cancelLabel={t.returnOps.cancel}
          confirmLabel={handle.busy ? copy.busy : copy.label}
          pending={handle.busy}
          disabled={handle.busy || !confirmer.stands || (asked && written === "")}
          refusal={handle.notice?.tone === "error" ? handle.notice.text : null}
          onConfirm={() => confirmer.confirm(handle.submit)}
        >
          {children}
          {asked && (
            <div className="flex flex-col gap-1">
              <Label htmlFor={noteId}>{copy.note}</Label>
              <textarea
                id={noteId}
                required
                maxLength={NOTE_MAX}
                rows={3}
                value={note}
                readOnly={handle.busy}
                onChange={(event) => setNote(event.target.value)}
                className="border-input bg-card text-foreground rounded-xl border px-3.5 py-2 text-sm"
              />
            </div>
          )}
        </AcceptDialog>
      }
    >
      <Button
        ref={trigger}
        type="button"
        size="sm"
        variant="outline"
        className="self-start aria-disabled:opacity-50"
        disabled={!sendable && !handle.busy}
        aria-disabled={handle.busy || undefined}
        onClick={() => !handle.busy && confirmer.ask()}
      >
        {handle.busy ? copy.busy : copy.label}
      </Button>
    </OperationShell>
  );
}

/**
 * Sends a decided refund that was never paid, for the decided amount. The API finds the refund by its own key first, so
 * one that is still not confirmed is asked about, never sent a second time.
 */
export function FinishRefundForm({
  amount,
  alreadyRefunded,
  ...props
}: ReturnFormProps & {
  /** The decided amount, formatted. */
  readonly amount: string;
  /** What the order's refunds already come to, formatted; `null` when nothing. */
  readonly alreadyRefunded: string | null;
}) {
  const k = props.t.returnRefund;
  return (
    <ConfirmedForm
      {...props}
      operation="finish-refund"
      action={finishRefundAction}
      offered={refundOutstanding(props.returnRequest)}
      noteWhen={(refusal) => refusal === "RETURN_REFUND_UNPROVEN"}
      copy={{
        label: k.finish,
        busy: k.finishing,
        title: k.finishTitle,
        warning: k.finishWarning.replace("{amount}", amount),
        note: k.unprovenNote,
        done: k.finishDone,
      }}
    >
      {alreadyRefunded !== null && (
        <p className="text-sm font-medium">
          {k.alreadyRefunded.replace("{amount}", alreadyRefunded)}
        </p>
      )}
    </ConfirmedForm>
  );
}

/** Ends a return whose refund will not be paid. The reason is stored with who gave it. */
export function CloseWithoutRefundForm(props: ReturnFormProps) {
  const k = props.t.returnRefund;
  return (
    <ConfirmedForm
      {...props}
      operation="close-without-refund"
      action={closeWithoutRefundAction}
      offered={closableWithoutRefund(props.returnRequest)}
      noteWhen={() => true}
      copy={{
        label: k.closeWithout,
        busy: props.t.returnLifecycle.closing,
        title: k.closeWithoutTitle,
        warning: k.closeWithoutWarning,
        note: k.noteLabel,
        done: props.t.returnLifecycle.closeDone,
      }}
    />
  );
}
