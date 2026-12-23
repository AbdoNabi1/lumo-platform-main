"use client";

import { useId, useState, type FormEvent } from "react";
import { Button, Input, Label } from "@platform/ui";
import { markReceivedAction } from "@/app/orders/[orderId]/returns/actions";
import { receiveControlId } from "./control-ids";
import { OperationShell } from "./operation-shell";
import { canPress, formShown, noteField, returnIntent, type ReturnFormProps } from "./return-form";
import { useReturnOperation } from "./use-return-operation";

/**
 * Staff attest, under their own name, that the package arrived: the first receipt, or a new one where the stored
 * receipt is legacy or missing. It records who said so; it verifies nothing.
 */
export function ReceiveForm(props: ReturnFormProps) {
  const { orderId, returnRequest, identity, permitted, fresh, headingId, panelHost, t } = props;
  const copy = t.returnLifecycle;
  const [note, setNote] = useState("");
  const id = useId();
  const handle = useReturnOperation({
    operation: "mark-received",
    identity,
    orderId,
    returnId: returnRequest.id,
    version: returnRequest.version,
    allowed: permitted && fresh,
    action: markReceivedAction,
    t,
    successText: () => copy.receivedDone,
    onSuccess: () => setNote(""),
  });
  const { status, receipt } = returnRequest;
  const eligible =
    fresh &&
    (status === "rma_generated" ||
      ((status === "package_received" || status === "inspection_completed") &&
        receipt?.kind !== "manual"));
  const intent = () => returnIntent("mark-received", returnRequest, noteField(note));

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (canPress(eligible, handle)) handle.submit(intent());
  };

  return (
    <OperationShell
      operation="mark-received"
      handle={handle}
      t={t}
      headingId={headingId}
      panelHost={panelHost}
      eligible={eligible}
      visible={formShown(permitted, eligible, handle)}
      reenterHint={t.returnOps.reenter}
    >
      <form onSubmit={submit} className="flex flex-col gap-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-note`} className="text-muted-foreground text-xs">
            {copy.receiveNoteLabel}
          </Label>
          <Input
            id={`${id}-note`}
            value={note}
            maxLength={500}
            disabled={handle.busy}
            aria-describedby={`${id}-hint`}
            onChange={(event) => setNote(event.target.value)}
          />
          <p id={`${id}-hint`} className="text-muted-foreground text-xs">
            {copy.receiveHint}
          </p>
        </div>
        <Button
          id={receiveControlId(returnRequest.id)}
          type="submit"
          size="sm"
          className="self-start"
          loading={handle.busy}
          disabled={!canPress(eligible, handle)}
        >
          {handle.busy ? copy.markingReceived : copy.markReceived}
        </Button>
      </form>
    </OperationShell>
  );
}
