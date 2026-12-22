"use client";

import { useId, useState } from "react";
import { Button, Input, Label } from "@platform/ui";
import { decideReturnAction } from "@/app/orders/[orderId]/returns/actions";
import { OperationShell } from "./operation-shell";
import { formShown, noteField, returnIntent, type ReturnFormProps } from "./return-form";
import { useReturnOperation } from "./use-return-operation";

/** requested -> approved or rejected, with an optional note. Enter in the note chooses neither. */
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
    action: decideReturnAction,
    t,
    successText: (_result, sent) =>
      sent.fields.some(([name, value]) => name === "approved" && value === "true")
        ? copy.approvedDone
        : copy.rejectedDone,
    onSuccess: () => setNote(""),
  });
  const eligible = fresh && returnRequest.status === "requested";

  const intent = (approved: boolean) =>
    returnIntent("decision", returnRequest, [["approved", String(approved)], ...noteField(note)]);

  const send = (approved: boolean) => {
    if (!handle.ready || !eligible) return;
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
      visible={formShown(permitted, eligible, handle)}
      onSendAgain={permitted ? () => handle.resend([intent(true), intent(false)]) : undefined}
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
            disabled={!handle.ready || !eligible}
            onClick={() => send(true)}
          >
            {handle.busy && chosen === true ? copy.approving : copy.approve}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive"
            loading={handle.busy && chosen === false}
            disabled={!handle.ready || !eligible}
            onClick={() => send(false)}
          >
            {handle.busy && chosen === false ? copy.rejecting : copy.reject}
          </Button>
        </div>
      </form>
    </OperationShell>
  );
}
