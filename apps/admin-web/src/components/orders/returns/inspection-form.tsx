"use client";

import { useId, useState } from "react";
import { Button, Input, Label } from "@platform/ui";
import { recordInspectionAction } from "@/app/orders/[orderId]/returns/actions";
import type { ReturnLineDto } from "@/lib/returns/list-dto";
import { OperationShell } from "./operation-shell";
import { formShown, noteField, returnIntent, type ReturnFormProps } from "./return-form";
import { useReturnOperation } from "./use-return-operation";

/**
 * One line's inspection: the inspector ticks that the whole quantity was checked (never ticked for them) and says
 * passed or failed. Asked again where the stored result is missing or recorded the old way; a `review` line gets an
 * explanation on the card and no button.
 */
export function InspectionForm(props: ReturnFormProps & { readonly line: ReturnLineDto }) {
  const { orderId, returnRequest, line, identity, permitted, fresh, headingId, panelHost, t } =
    props;
  const copy = t.returnLifecycle;
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState(false);
  const [chosen, setChosen] = useState<boolean | null>(null);
  const id = useId();
  const handle = useReturnOperation({
    operation: "inspection",
    identity,
    orderId,
    returnId: returnRequest.id,
    lineRef: line.orderItemRef,
    action: recordInspectionAction,
    t,
    successText: () => copy.inspectionDone,
    onSuccess: () => {
      setNote("");
      setConfirmed(false);
    },
  });
  const { status, inspectionReview } = returnRequest;
  const eligible =
    fresh &&
    !inspectionReview &&
    (status === "package_received" || status === "inspection_completed") &&
    (line.inspection === null || line.inspection.state === "legacy");

  const intent = (passed: boolean) =>
    returnIntent("inspection", returnRequest, [
      ["itemRef", line.orderItemRef],
      ["passed", String(passed)],
      ["confirmedQuantity", String(line.quantity)],
      ...noteField(note),
    ]);

  /** The quantity is posted only after the explicit tick. */
  const confirmedOrShown = () => {
    if (confirmed) return true;
    setError(true);
    document.getElementById(`${id}-confirm`)?.focus();
    return false;
  };

  const send = (passed: boolean) => {
    if (!handle.ready || !eligible || !confirmedOrShown()) return;
    setChosen(passed);
    handle.submit(intent(passed));
  };

  const verdict = (passed: boolean) => (
    <Button
      type="button"
      size="sm"
      variant={passed ? "primary" : "destructive"}
      loading={handle.busy && chosen === passed}
      disabled={!handle.ready || !eligible}
      onClick={() => send(passed)}
    >
      {handle.busy && chosen === passed
        ? copy.recordingInspection
        : passed
          ? copy.inspectionPass
          : copy.inspectionFail}
    </Button>
  );

  return (
    <OperationShell
      operation="inspection"
      handle={handle}
      t={t}
      headingId={headingId}
      panelHost={panelHost}
      eligible={eligible}
      visible={formShown(permitted, eligible, handle)}
      onSendAgain={
        permitted
          ? () => {
              if (confirmedOrShown()) handle.resend([intent(true), intent(false)]);
            }
          : undefined
      }
      reenterHint={t.returnOps.reenter}
    >
      <form onSubmit={(event) => event.preventDefault()} className="mt-2 flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <input
            type="checkbox"
            id={`${id}-confirm`}
            checked={confirmed}
            disabled={handle.busy}
            aria-invalid={error || undefined}
            aria-describedby={error ? `${id}-error` : undefined}
            onChange={(event) => {
              setConfirmed(event.target.checked);
              setError(false);
            }}
          />
          <Label htmlFor={`${id}-confirm`}>
            {copy.inspectionConfirm.replace("{quantity}", String(line.quantity))}
          </Label>
        </div>
        {error && (
          <p id={`${id}-error`} role="alert" className="text-destructive text-xs">
            {copy.inspectionConfirmRequired}
          </p>
        )}
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-note`} className="text-muted-foreground text-xs">
            {copy.inspectionNoteLabel}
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
          {verdict(true)}
          {verdict(false)}
        </div>
      </form>
    </OperationShell>
  );
}
