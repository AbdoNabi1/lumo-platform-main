"use client";

import { useId, useState, type FormEvent } from "react";
import { Button, Card, CardContent, CardHeader, CardTitle, Input, Label } from "@platform/ui";
import { createReturnAction } from "@/app/orders/[orderId]/returns/actions";
import { canonicalRef } from "@/lib/returns/check";
import { createFingerprint } from "@/lib/returns/pending-operation";
import type { SubmittedCreateLine } from "@/lib/returns/write-proof";
import type { Dictionary } from "@/messages/en";
import { LineLabel } from "./line-label";
import { OperationShell } from "./operation-shell";
import { RETURNS_TITLE_ID } from "./page-title";
import { useReturnOperation, type ReturnIdentity, type ReturnIntent } from "./use-return-operation";

/** One order line as the server counts it, with the names the order shows. */
export interface CreateLine {
  readonly ref: string;
  readonly name: string;
  readonly variantTitle: string | null;
  readonly ordered: number;
  readonly available: number;
  readonly blocked: boolean;
}

interface Draft {
  readonly include?: boolean;
  readonly quantity?: string;
  readonly reason?: string;
  readonly note?: string;
}

export const CREATE_HEADING_ID = "returns-create-heading";

/**
 * Open a return. New returns are offered only while something is returnable; while an earlier create is unconfirmed,
 * every line can be entered again up to what was ordered, because the server replays before it counts capacity.
 */
export function CreateReturnForm({
  orderId,
  identity,
  lines,
  permitted,
  fresh,
  canStart,
  returnIds,
  t,
}: {
  readonly orderId: string;
  readonly identity: ReturnIdentity;
  readonly lines: readonly CreateLine[];
  /** This viewer's role may open returns. */
  readonly permitted: boolean;
  /** The list on screen is the latest read. */
  readonly fresh: boolean;
  /** The latest read allows a NEW return (it gates only starting one). */
  readonly canStart: boolean;
  /** The returns of this order: only one of them is ever linked. */
  readonly returnIds: readonly string[];
  readonly t: Dictionary;
}) {
  const copy = t.returnCreateForm;
  const [draft, setDraft] = useState<Readonly<Record<string, Draft>>>({});
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const id = useId();
  const handle = useReturnOperation({
    operation: "create",
    identity,
    orderId,
    returnId: null,
    version: null,
    allowed: permitted && fresh,
    action: createReturnAction,
    t,
    successText: (result) =>
      result?.operation === "create" && result.replay ? copy.openedBefore : copy.opened,
    onSuccess: () => setDraft({}),
    // every chosen line still listed, open and large enough, on an order that takes a new return
    stillOffered: (intent) => {
      const posted = new Map(intent.fields);
      return (
        canStart &&
        intent.fields.every(([name, ref]) => {
          if (name !== "includeItem") return true;
          const line = lines.find((other) => other.ref === ref);
          return (
            line !== undefined &&
            !line.blocked &&
            Number(posted.get(`quantity_${ref}`)) <= line.available
          );
        })
      );
    },
  });

  const replay = handle.recovering;
  const returnable = lines.some((line) => !line.blocked && line.available > 0);
  const offered = canStart && returnable;
  const enabled = (line: CreateLine) => replay || (canStart && !line.blocked && line.available > 0);
  const max = (line: CreateLine) => (replay ? line.ordered : line.available);
  const quantityOf = (line: CreateLine) =>
    draft[line.ref]?.quantity ?? String(Math.max(line.available, 1));
  const fieldId = (ref: string, name: string) => `${id}-${ref}-${name}`;

  const edit = (ref: string, change: Draft) => {
    setDraft((previous) => ({ ...previous, [ref]: { ...previous[ref], ...change } }));
    setErrors({});
  };

  /** The draft as an intent; else the errors are shown and the first bad field focused. */
  const read = (): ReturnIntent | null => {
    const found: Record<string, string> = {};
    const chosen: SubmittedCreateLine[] = [];
    let first: string | undefined;
    const bad = (field: string, message: string) => {
      found[field] = message;
      first ??= field;
    };
    for (const line of lines) {
      if (!enabled(line) || draft[line.ref]?.include !== true) continue;
      const text = quantityOf(line).trim();
      const quantity = /^\d{1,9}$/.test(text) ? Number(text) : 0;
      if (quantity < 1 || quantity > max(line)) {
        bad(fieldId(line.ref, "quantity"), copy.errorQuantity.replace("{max}", String(max(line))));
      }
      const reasonCode = (draft[line.ref]?.reason ?? "").trim();
      if (reasonCode === "") bad(fieldId(line.ref, "reason"), copy.errorReason);
      const note = draft[line.ref]?.note ?? "";
      chosen.push({
        orderItemRef: line.ref,
        quantity,
        reasonCode,
        ...(note === "" ? {} : { reasonNote: note }),
      });
    }
    if (chosen.length === 0) {
      const line = lines.find(enabled);
      if (line !== undefined) first = fieldId(line.ref, "include");
      found["items"] = copy.errorNothingSelected;
    }
    setErrors(found);
    if (first !== undefined) {
      document.getElementById(first)?.focus();
      return null;
    }
    return {
      fields: chosen.flatMap((line) => [
        ["includeItem", line.orderItemRef] as const,
        [`quantity_${line.orderItemRef}`, String(line.quantity)] as const,
        [`reasonCode_${line.orderItemRef}`, line.reasonCode] as const,
        ...(line.reasonNote === undefined
          ? []
          : [[`reasonNote_${line.orderItemRef}`, line.reasonNote] as const]),
      ]),
      fingerprint: () => createFingerprint(orderId, chosen),
    };
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!handle.ready || (!offered && !replay)) return;
    const intent = read();
    if (intent !== null) handle.submit(intent);
  };

  const state = handle.notice?.state;
  const created =
    state?.status === "success" && state.result?.operation === "create"
      ? state.result.returnId
      : state?.status === "error" && state.details?.code === "RETURN_SUBMISSION_CONFLICT"
        ? state.details.returnId
        : undefined;
  const linked =
    created === undefined
      ? undefined
      : returnIds.find((other) => canonicalRef(other) === canonicalRef(created));

  // the owner stays mounted; without the role its card shows only what is outstanding
  if (!permitted && !handle.outstanding) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2" id={CREATE_HEADING_ID} tabIndex={-1}>
          {copy.title}
        </CardTitle>
      </CardHeader>
      <CardContent>
        {lines.length === 0 && <p className="text-muted-foreground text-sm">{copy.noItems}</p>}
        <OperationShell
          operation="create"
          handle={handle}
          t={t}
          // without the role this card may go with its last message: focus then needs the page's own title
          headingId={permitted ? CREATE_HEADING_ID : RETURNS_TITLE_ID}
          visible={permitted && lines.length > 0}
          reenterHint={t.returnOps.reenterCreate}
          notice={
            linked !== undefined && (
              <a className="underline" href={`#return-${linked}-heading`}>
                {copy.seeReturn}
              </a>
            )
          }
        >
          <form noValidate onSubmit={submit} className="flex flex-col gap-4">
            <p className="text-muted-foreground text-sm">
              {returnable || replay ? copy.subtitle : copy.nothingReturnable}
            </p>
            {errors["items"] !== undefined && (
              <p id={`${id}-items`} role="alert" className="text-destructive text-sm">
                {errors["items"]}
              </p>
            )}
            {lines.map((line) => {
              const chosen = draft[line.ref];
              const quantityError = errors[fieldId(line.ref, "quantity")];
              const reasonError = errors[fieldId(line.ref, "reason")];
              return (
                <fieldset
                  key={line.ref}
                  disabled={!enabled(line) || handle.busy}
                  className="border-border grid gap-3 rounded-xl border p-4 sm:grid-cols-3"
                >
                  <legend className="px-1 font-medium">
                    <LineLabel line={line} />
                  </legend>
                  <div className="flex flex-col gap-1 sm:col-span-3">
                    <div className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        id={fieldId(line.ref, "include")}
                        checked={chosen?.include === true}
                        aria-invalid={(errors["items"] !== undefined && enabled(line)) || undefined}
                        aria-describedby={errors["items"] === undefined ? undefined : `${id}-items`}
                        onChange={(event) => edit(line.ref, { include: event.target.checked })}
                      />
                      <Label htmlFor={fieldId(line.ref, "include")}>{copy.includeItem}</Label>
                    </div>
                    <p className="text-muted-foreground text-xs">
                      {line.blocked
                        ? copy.lineBlocked
                        : line.available <= 0
                          ? copy.nothingLeft.replace("{ordered}", String(line.ordered))
                          : copy.remaining
                              .replace("{available}", String(line.available))
                              .replace("{ordered}", String(line.ordered))}
                    </p>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={fieldId(line.ref, "quantity")} className="text-xs">
                      {copy.quantityLabel}
                    </Label>
                    <Input
                      id={fieldId(line.ref, "quantity")}
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={max(line)}
                      value={quantityOf(line)}
                      aria-invalid={quantityError !== undefined || undefined}
                      aria-describedby={
                        quantityError === undefined
                          ? undefined
                          : `${fieldId(line.ref, "quantity")}-error`
                      }
                      onChange={(event) => edit(line.ref, { quantity: event.target.value })}
                    />
                    {quantityError !== undefined && (
                      <p
                        id={`${fieldId(line.ref, "quantity")}-error`}
                        className="text-destructive text-xs"
                      >
                        {quantityError}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={fieldId(line.ref, "reason")} className="text-xs">
                      {copy.reasonCodeLabel}
                    </Label>
                    <Input
                      id={fieldId(line.ref, "reason")}
                      value={chosen?.reason ?? ""}
                      aria-invalid={reasonError !== undefined || undefined}
                      aria-describedby={
                        reasonError === undefined
                          ? undefined
                          : `${fieldId(line.ref, "reason")}-error`
                      }
                      onChange={(event) => edit(line.ref, { reason: event.target.value })}
                    />
                    {reasonError !== undefined && (
                      <p
                        id={`${fieldId(line.ref, "reason")}-error`}
                        className="text-destructive text-xs"
                      >
                        {reasonError}
                      </p>
                    )}
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor={fieldId(line.ref, "note")} className="text-xs">
                      {copy.reasonNoteLabel}
                    </Label>
                    <Input
                      id={fieldId(line.ref, "note")}
                      value={chosen?.note ?? ""}
                      onChange={(event) => edit(line.ref, { note: event.target.value })}
                    />
                  </div>
                </fieldset>
              );
            })}
            {(offered || handle.unsettled !== null || handle.notice?.tone === "error") && (
              <Button
                type="submit"
                className="self-start"
                loading={handle.busy}
                disabled={!handle.ready || (!offered && !replay)}
              >
                {handle.busy ? copy.submitting : replay ? t.returnOps.sendAgain : copy.submit}
              </Button>
            )}
          </form>
        </OperationShell>
      </CardContent>
    </Card>
  );
}
