"use client";

import { useId, useState } from "react";
import { Button, Input, Label } from "@platform/ui";
import { recordInspectionAction } from "@/app/orders/[orderId]/returns/actions";
import type { ReturnLineDto } from "@/lib/returns/list-dto";
import { inspectionControlId } from "./control-ids";
import { LineLabel, lineText, type LineName } from "./line-label";
import { OperationShell } from "./operation-shell";
import { canPress, formShown, noteField, returnIntent, type ReturnFormProps } from "./return-form";
import { useReturnOperation } from "./use-return-operation";

/**
 * One line's inspection: the inspector ticks that the whole quantity was checked (never ticked for them) before
 * passed or failed can be pressed. Asked again where the stored result is missing or recorded the old way; a `review` line gets an
 * explanation on the card and no button.
 */
export function InspectionForm(
  props: ReturnFormProps & { readonly line: ReturnLineDto; readonly name: LineName },
) {
  const { orderId, returnRequest, line, name, identity, permitted, fresh, headingId } = props;
  const { panelHost, t } = props;
  const copy = t.returnLifecycle;
  const [note, setNote] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [chosen, setChosen] = useState<boolean | null>(null);
  const id = useId();
  const tickId = inspectionControlId(returnRequest.id, line.orderItemRef);
  const handle = useReturnOperation({
    operation: "inspection",
    identity,
    orderId,
    returnId: returnRequest.id,
    version: returnRequest.version,
    allowed: permitted && fresh,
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
  // an old record is attested only as it was recorded: services/returns/src/domain/return-request.ts:644 refuses the other
  const recorded = line.inspection?.state === "legacy" ? line.inspection.passed : null;

  const intent = (passed: boolean) =>
    returnIntent("inspection", returnRequest, [
      ["itemRef", line.orderItemRef],
      ["passed", String(passed)],
      ["confirmedQuantity", String(line.quantity)],
      ...noteField(note),
    ]);

  const send = (passed: boolean) => {
    // the quantity is posted only after the explicit tick
    if (!canPress(eligible, handle) || !confirmed) return;
    setChosen(passed);
    handle.submit(intent(passed));
  };

  const verdict = (passed: boolean) => (
    <Button
      type="button"
      size="sm"
      variant={passed ? "primary" : "destructive"}
      loading={handle.busy && chosen === passed}
      disabled={!canPress(eligible, handle) || !confirmed}
      aria-describedby={confirmed ? undefined : `${id}-guide`}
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
      subject={{
        text: lineText(name, line.quantity),
        label: (
          <>
            <LineLabel line={name} /> <span className="tabular-nums">× {line.quantity}</span>
          </>
        ),
      }}
      handle={handle}
      t={t}
      headingId={headingId}
      panelHost={panelHost}
      eligible={eligible}
      visible={formShown(permitted, eligible, handle)}
      reenterHint={t.returnOps.reenter}
    >
      <form onSubmit={(event) => event.preventDefault()} className="mt-2 flex flex-col gap-2">
        <div className="flex items-center gap-2">
          <input
            type="checkbox"
            id={tickId}
            checked={confirmed}
            disabled={handle.busy}
            onChange={(event) => setConfirmed(event.target.checked)}
          />
          <Label htmlFor={tickId}>
            {copy.inspectionConfirm.replace("{quantity}", String(line.quantity))}
          </Label>
        </div>
        {!confirmed && (
          <p id={`${id}-guide`} className="text-muted-foreground text-xs">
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
          {recorded !== false && verdict(true)}
          {recorded !== true && verdict(false)}
        </div>
      </form>
    </OperationShell>
  );
}
