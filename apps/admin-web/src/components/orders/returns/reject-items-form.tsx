"use client";

import { useId, useState } from "react";
import { Input, Label } from "@platform/ui";
import { rejectItemsAction } from "@/app/orders/[orderId]/returns/actions";
import { OperationShell } from "./operation-shell";
import { RejectDialog } from "./reject-dialog";
import { canPress, formShown, noteField, returnIntent, type ReturnFormProps } from "./return-form";
import { useConfirm } from "./use-confirm";
import { useReturnOperation } from "./use-return-operation";

/**
 * inspection_completed -> items_rejected, behind the confirm dialog. The request is owned here, outside the dialog:
 * Cancel and Escape close it while the request is out, nothing is sent twice, and the answer never reopens it.
 */
export function RejectItemsForm(props: ReturnFormProps) {
  const { orderId, returnRequest, identity, permitted, fresh, headingId, panelHost, t } = props;
  const copy = t.returnLifecycle;
  const [note, setNote] = useState("");
  const id = useId();
  const handle = useReturnOperation({
    operation: "reject-items",
    identity,
    orderId,
    returnId: returnRequest.id,
    version: returnRequest.version,
    allowed: permitted && fresh,
    action: rejectItemsAction,
    t,
    successText: () => copy.rejectDone,
    onSuccess: () => setNote(""),
  });
  const eligible = fresh && returnRequest.status === "inspection_completed";
  const intent = () => returnIntent("reject-items", returnRequest, noteField(note));
  const refusal = handle.notice?.tone === "error" ? handle.notice.text : null;
  const visible = formShown(permitted, eligible, handle);
  const mode = handle.unsettled === null ? "first" : "resend";
  const rejection = useConfirm({
    // the note is typed in the dialog itself, so it is read at the confirm and is no part of the basis
    now: canPress(eligible, handle)
      ? {
          mode,
          basis: JSON.stringify([
            mode,
            handle.unsettled?.observed,
            returnRequest.id,
            returnRequest.version,
          ]),
          payload: intent(),
        }
      : null,
    over: !visible,
    busy: handle.busy,
    succeeded: handle.notice?.tone === "success",
  });

  return (
    <OperationShell
      operation="reject-items"
      handle={handle}
      t={t}
      headingId={headingId}
      panelHost={panelHost}
      eligible={eligible}
      visible={visible}
      reenterHint={t.returnOps.reenter}
    >
      <RejectDialog
        open={rejection.ticket !== null}
        onAsk={rejection.ask}
        onClose={rejection.close}
        offered={eligible || handle.busy || handle.recovering}
        busy={handle.busy}
        ready={handle.ready}
        label={handle.busy ? copy.rejectingItems : copy.rejectItems}
        title={copy.rejectTitle}
        description={copy.rejectWarning}
        cancelLabel={copy.rejectCancel}
        confirmLabel={handle.busy ? copy.rejectingItems : copy.rejectItems}
        disabled={!rejection.stands}
        refusal={refusal}
        onConfirm={() => rejection.confirm((asked) => handle.submit(asked))}
      >
        <div className="flex flex-col gap-1.5">
          <Label htmlFor={`${id}-note`}>{copy.rejectNoteLabel}</Label>
          <Input
            id={`${id}-note`}
            value={note}
            maxLength={500}
            disabled={handle.busy}
            onChange={(event) => setNote(event.target.value)}
          />
        </div>
      </RejectDialog>
    </OperationShell>
  );
}
