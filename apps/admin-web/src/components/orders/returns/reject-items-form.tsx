"use client";

import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  Label,
} from "@platform/ui";
import { rejectItemsAction } from "@/app/orders/[orderId]/returns/actions";
import { OperationShell } from "./operation-shell";
import { canPress, formShown, noteField, returnIntent, type ReturnFormProps } from "./return-form";
import { useReturnOperation } from "./use-return-operation";

/**
 * inspection_completed -> items_rejected, behind a Dialog. The request is owned here, outside the dialog: Cancel and
 * Escape close it while the request is out, nothing is sent twice, and the answer never reopens it.
 */
export function RejectItemsForm(props: ReturnFormProps) {
  const { orderId, returnRequest, identity, permitted, fresh, headingId, panelHost, t } = props;
  const copy = t.returnLifecycle;
  const [note, setNote] = useState("");
  const [open, setOpen] = useState(false);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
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
  const succeeded = handle.notice?.tone === "success";
  const refusal = handle.notice?.tone === "error" ? handle.notice.text : null;
  const visible = formShown(permitted, eligible, handle);
  // a dialog whose form is taken away is closed for good, not waiting to come back
  if (open && !visible) setOpen(false);

  useEffect(() => {
    if (succeeded) setOpen(false);
  }, [succeeded]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (canPress(eligible, handle)) handle.submit(intent());
  };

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
      <Dialog open={open} onOpenChange={setOpen}>
        {(eligible || handle.busy || handle.recovering) && (
          <DialogTrigger asChild>
            <Button
              ref={trigger}
              type="button"
              size="sm"
              variant="destructive"
              className="self-start aria-disabled:opacity-50"
              disabled={!handle.ready && !handle.busy}
              aria-disabled={handle.busy || undefined}
              onClick={(event) => {
                // pending: the one request is not reopened for a second one
                if (handle.busy) event.preventDefault();
              }}
            >
              {handle.busy ? copy.rejectingItems : copy.rejectItems}
            </Button>
          </DialogTrigger>
        )}
        <DialogContent
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancel.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!succeeded && trigger.current !== null) trigger.current.focus();
            else document.getElementById(headingId)?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{copy.rejectTitle}</DialogTitle>
            <DialogDescription>{copy.rejectWarning}</DialogDescription>
          </DialogHeader>
          <form onSubmit={submit} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor={`${id}-note`}>{copy.rejectNoteLabel}</Label>
              <Input
                id={`${id}-note`}
                value={note}
                maxLength={500}
                onChange={(event) => setNote(event.target.value)}
              />
            </div>
            {refusal !== null && (
              <p role="alert" className="text-destructive text-sm">
                {refusal}
              </p>
            )}
            <DialogFooter>
              <Button ref={cancel} type="button" variant="outline" onClick={() => setOpen(false)}>
                {copy.rejectCancel}
              </Button>
              <Button
                type="submit"
                variant="destructive"
                loading={handle.busy}
                disabled={!canPress(eligible, handle)}
              >
                {handle.busy ? copy.rejectingItems : copy.rejectItems}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </OperationShell>
  );
}
