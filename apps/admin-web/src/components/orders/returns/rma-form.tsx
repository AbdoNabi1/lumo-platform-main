"use client";

import { useId, useState, type FormEvent } from "react";
import { Button, Input, Label } from "@platform/ui";
import { generateRmaAction } from "@/app/orders/[orderId]/returns/actions";
import { OperationShell } from "./operation-shell";
import { formShown, returnIntent, type ReturnFormProps } from "./return-form";
import { useReturnOperation } from "./use-return-operation";

/** approved -> the return gets its number. */
export function RmaForm(props: ReturnFormProps) {
  const { orderId, returnRequest, identity, permitted, fresh, headingId, panelHost, t } = props;
  const copy = t.returnLifecycle;
  const [number, setNumber] = useState("");
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const handle = useReturnOperation({
    operation: "rma",
    identity,
    orderId,
    returnId: returnRequest.id,
    action: generateRmaAction,
    t,
    successText: () => copy.rmaDone,
    onSuccess: () => setNumber(""),
  });
  const eligible = fresh && returnRequest.status === "approved";
  const state = handle.notice?.state;
  const fieldError =
    error ?? (state?.status === "error" ? (state.fieldErrors["rmaNumber"] ?? null) : null);

  const read = () => {
    const rmaNumber = number.trim();
    if (rmaNumber === "") {
      setError(copy.rmaRequired);
      document.getElementById(`${id}-number`)?.focus();
      return null;
    }
    return returnIntent("rma", returnRequest, [["rmaNumber", rmaNumber]]);
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!handle.ready || !eligible) return;
    const intent = read();
    if (intent !== null) handle.submit(intent);
  };

  return (
    <OperationShell
      operation="rma"
      handle={handle}
      t={t}
      headingId={headingId}
      panelHost={panelHost}
      visible={formShown(permitted, eligible, handle)}
      onSendAgain={
        permitted
          ? () => {
              const intent = read();
              if (intent !== null) handle.resend([intent]);
            }
          : undefined
      }
      reenterHint={t.returnOps.reenter}
    >
      <form noValidate onSubmit={submit} className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${id}-number`} className="text-muted-foreground text-xs">
            {copy.rmaNumberLabel}
          </Label>
          <Input
            id={`${id}-number`}
            dir="auto"
            value={number}
            disabled={handle.busy}
            aria-invalid={fieldError !== null || undefined}
            aria-describedby={fieldError === null ? undefined : `${id}-error`}
            onChange={(event) => {
              setNumber(event.target.value);
              setError(null);
            }}
          />
          {fieldError !== null && (
            <p id={`${id}-error`} className="text-destructive text-xs">
              {fieldError}
            </p>
          )}
        </div>
        <Button type="submit" size="sm" loading={handle.busy} disabled={!handle.ready || !eligible}>
          {handle.busy ? copy.generatingRma : copy.generateRma}
        </Button>
      </form>
    </OperationShell>
  );
}
