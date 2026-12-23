"use client";

import { useEffect, useId, useState } from "react";
import { Button, Input, Label } from "@platform/ui";
import { decideReturnAction } from "@/app/orders/[orderId]/returns/actions";
import { OperationShell } from "./operation-shell";
import { RejectDialog } from "./reject-dialog";
import { canPress, formShown, noteField, returnIntent, type ReturnFormProps } from "./return-form";
import { useReturnOperation } from "./use-return-operation";

/** requested -> approved or rejected, with an optional note. Rejecting asks first. Enter in the note chooses neither. */
export function DecisionForm(props: ReturnFormProps) {
  const { orderId, returnRequest, identity, permitted, fresh, headingId, panelHost, t } = props;
  const copy = t.returnLifecycle;
  const [note, setNote] = useState("");
  const [chosen, setChosen] = useState<boolean | null>(null);
  const id = useId();
  const handle = useReturnOperation({
    operation: "decision",
    identity,
    orderId,
    returnId: returnRequest.id,
    version: returnRequest.version,
    allowed: permitted && fresh,
    action: decideReturnAction,
    t,
    successText: (_result, sent) =>
      sent.fields.some(([name, value]) => name === "approved" && value === "true")
        ? copy.approvedDone
        : copy.rejectedDone,
    onSuccess: () => setNote(""),
  });
  const eligible = fresh && returnRequest.status === "requested";
  const visible = formShown(permitted, eligible, handle);
  const [asking, setAsking] = useState(false);
  // a dialog whose form is taken away is closed for good, not waiting to come back
  if (asking && !visible) setAsking(false);
  const succeeded = handle.notice?.tone === "success";
  useEffect(() => {
    if (succeeded) setAsking(false);
  }, [succeeded]);

  const intent = (approved: boolean) =>
    returnIntent("decision", returnRequest, [["approved", String(approved)], ...noteField(note)]);

  const send = (approved: boolean) => {
    if (!canPress(eligible, handle)) return;
    setChosen(approved);
    handle.submit(intent(approved));
  };

  return (
    <OperationShell
      operation="decision"
      handle={handle}
      t={t}
      headingId={headingId}
      panelHost={panelHost}
      visible={visible}
      reenterHint={t.returnOps.reenter}
    >
      <form onSubmit={(event) => event.preventDefault()} className="flex flex-col gap-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-note`} className="text-muted-foreground text-xs">
            {copy.decisionNoteLabel}
          </Label>
          <Input
            id={`${id}-note`}
            value={note}
            maxLength={500}
            disabled={handle.busy}
            onChange={(event) => setNote(event.target.value)}
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            loading={handle.busy && chosen === true}
            disabled={!canPress(eligible, handle)}
            onClick={() => send(true)}
          >
            {handle.busy && chosen === true ? copy.approving : copy.approve}
          </Button>
          <RejectDialog
            open={asking}
            setOpen={setAsking}
            offered={eligible || handle.busy || handle.recovering}
            busy={handle.busy && chosen === false}
            ready={canPress(eligible, handle)}
            label={handle.busy && chosen === false ? copy.rejecting : copy.reject}
            title={copy.rejectReturnTitle}
            description={copy.rejectReturnWarning}
            cancelLabel={t.returnOps.cancel}
            confirmLabel={copy.rejectReturnConfirm}
            disabled={!canPress(eligible, handle)}
            // only what answered a rejection: a refused approval stays outside
            refusal={
              chosen === false && handle.notice?.tone === "error" ? handle.notice.text : null
            }
            onConfirm={() => send(false)}
          >
            {note.trim() !== "" && (
              <p className="text-muted-foreground text-sm">
                {copy.decisionNoteLabel}: <bdi dir="auto">{note.trim()}</bdi>
              </p>
            )}
          </RejectDialog>
        </div>
      </form>
    </OperationShell>
  );
}
