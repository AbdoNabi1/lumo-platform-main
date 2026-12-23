"use client";

import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@platform/ui";
import { acceptDecisionAction } from "@/app/orders/[orderId]/returns/actions";
import { acceptSummary } from "@/lib/returns/accept-summary";
import { canonicalRef } from "@/lib/returns/check";
import type { PendingAcceptLine } from "@/lib/returns/pending-operation";
import { AcceptChosen } from "./accept-chosen";
import { AcceptDialog } from "./accept-dialog";
import { acceptIntent } from "./accept-intent";
import { AcceptLine, estimateText, fieldId, manualText } from "./accept-line";
import { AcceptResult, type ResultLine } from "./accept-result";
import {
  acceptable,
  acceptWithheld,
  inspectable,
  inspectionGaps,
  restockBlock,
  settleDraft,
  type AcceptDraft,
  type OrderFacts,
} from "./accept-rules";
import { lineText, type LineName } from "./line-label";
import { OperationShell } from "./operation-shell";
import { canPress, type ReturnFormProps } from "./return-form";
import { inspectionControlId, receiveControlId } from "./control-ids";
import { useConfirm } from "./use-confirm";
import { useReturnOperation } from "./use-return-operation";

type Errors = Readonly<Record<string, "choice" | "location" | undefined>>;
type Places = Readonly<Record<string, string | null>>;

/** The names this preview gives its stock rows and warehouses, added to those seen before. */
function placesSeen(before: Places, props: AcceptFormProps): Places {
  const preview = props.returnRequest.acceptPreview;
  if (preview === undefined || !("lines" in preview)) return before;
  const found: Record<string, string | null> = {};
  for (const row of preview.lines.flatMap((line) => line.candidates)) {
    for (const id of [canonicalRef(row.itemId), canonicalRef(row.warehouseId)]) {
      if (before[id] !== row.warehouseName) found[id] = row.warehouseName;
    }
  }
  return Object.keys(found).length === 0 ? before : { ...before, ...found };
}

type AcceptFormProps = ReturnFormProps & {
  readonly nameOf: (ref: string) => LineName;
  /** This return is no longer in the readable list: nothing of it is stated. */
  readonly gone: boolean;
  /** What the order says of these lines: see {@link OrderFacts}. */
  readonly facts: OrderFacts;
  /** Whether the role may also record what is missing. */
  readonly canRecord: { readonly inspection: boolean; readonly receipt: boolean };
  /** Who decided and when, once the list says. */
  readonly decidedBy: ReactNode;
};

/**
 * inspection_completed -> items_accepted: a choice for every line, a location where stock goes back, an estimate, and
 * a confirm. What is confirmed is what is sent; a lost answer is sent again only from the stored record. What the server
 * did is stated from its answer, then from the list.
 */
export function AcceptForm(props: AcceptFormProps) {
  const { orderId, returnRequest, identity, permitted, fresh, headingId, panelHost, t } = props;
  const { nameOf, gone, canRecord, decidedBy, facts } = props;
  const copy = t.returnAccept;
  const [draft, setDraft] = useState<AcceptDraft>({});
  const [errors, setErrors] = useState<Errors>({});
  const [places, setPlaces] = useState<Places>({});
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const handle = useReturnOperation({
    operation: "accept-decision",
    identity,
    orderId,
    returnId: returnRequest.id,
    version: returnRequest.version,
    allowed: permitted && fresh,
    action: acceptDecisionAction,
    once: true,
    t,
    successText: () => copy.done,
    onSuccess: () => setDraft({}),
    stillOffered: (intent) =>
      intent.accept !== undefined && acceptable(returnRequest, intent.accept.lines, facts),
  });
  const { status, items, inspectionReview, receipt } = returnRequest;
  const eligible = fresh && status === "inspection_completed";
  const seen = placesSeen(places, props);
  if (seen !== places) setPlaces(seen);
  if (eligible) {
    const settled = settleDraft(returnRequest, draft, facts);
    if (settled !== draft) setDraft(settled);
  }

  const summary = acceptSummary(items, returnRequest.acceptPreview, draft);
  const lines: PendingAcceptLine[] = summary.flatMap((line) => {
    const disposition = draft[line.orderItemRef]?.disposition;
    if (!disposition) return [];
    const itemId = disposition === "restock" ? line.itemId : null;
    return [{ ref: line.orderItemRef, disposition, itemId }];
  });
  const gaps = inspectionGaps(returnRequest);
  const withheld = acceptWithheld(returnRequest, facts);
  const complete = !withheld && !inspectionReview && gaps.length === 0;
  const visible =
    permitted &&
    handle.unsettled === null &&
    (eligible || handle.busy || handle.notice?.tone === "error");
  const stored = handle.unsettled?.accept ?? null;
  const canSend = canPress(eligible, handle) && handle.unsettled === null;
  const canResend = handle.ready && stored !== null;
  const refusal = handle.notice?.tone === "error" ? handle.notice.text : null;
  /** What a press would have confirmed: the chosen lines as they would be posted, or the stored ones again. */
  const asked = () => {
    if (canSend && acceptable(returnRequest, lines, facts)) {
      const basis = JSON.stringify(["first", returnRequest.id, returnRequest.version, lines]);
      return { mode: "first", basis, payload: lines } as const;
    }
    if (canResend) {
      // version drift is no part of it: a stored accept is replayed as it was
      const basis = JSON.stringify(["resend", returnRequest.id, handle.unsettled?.observed]);
      return { mode: "resend", basis, payload: stored.lines } as const;
    }
    return null;
  };
  const confirmer = useConfirm<readonly PendingAcceptLine[]>({
    now: asked(),
    over: !permitted || handle.finished || gone,
    busy: handle.busy,
    succeeded: handle.notice?.tone === "success",
  });
  const ticket = confirmer.ticket;
  const resending = ticket?.mode === "resend";

  const quantityOf = (ref: string) =>
    items.find((item) => canonicalRef(item.orderItemRef) === canonicalRef(ref))?.quantity;

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSend) return;
    const found: Record<string, "choice" | "location"> = {};
    let first: string | undefined;
    for (const line of summary) {
      const state = line.state;
      const wrong =
        state === "unchosen" ? "choice" : state === "location_required" ? "location" : null;
      if (wrong === null) continue;
      found[line.orderItemRef] = wrong;
      first ??= fieldId(id, line.orderItemRef, wrong === "choice" ? "disposition" : "location");
    }
    setErrors(found);
    if (first !== undefined) document.getElementById(first)?.focus();
    else confirmer.ask();
  };

  const confirm = () =>
    confirmer.confirm((reviewed) => {
      if (resending) return handle.resendAccept();
      const accept = { expectedVersion: returnRequest.version, lines: reviewed };
      handle.submit(acceptIntent(returnRequest.id, accept));
    });

  const chosen = (of: readonly PendingAcceptLine[], estimates: boolean) => (
    <AcceptChosen
      lines={of}
      nameOf={nameOf}
      quantityOf={quantityOf}
      places={seen}
      t={t}
      note={(ref) => {
        if (!estimates) return null;
        const line = summary.find((other) => other.orderItemRef === ref);
        const estimate = line === undefined ? null : estimateText(line, t);
        const restock = draft[ref]?.disposition === "restock";
        const manual = restock ? manualText(returnRequest, ref, t) : null;
        return (
          <>
            {estimate !== null && <p className="text-muted-foreground text-xs">{estimate}</p>}
            {manual !== null && <p className="text-muted-foreground text-xs">{manual}</p>}
          </>
        );
      }}
    />
  );

  const listed: readonly ResultLine[] = items.flatMap((line) =>
    line.disposition === null
      ? []
      : [{ ref: line.orderItemRef, disposition: line.disposition, stock: line.outcome }],
  );
  const answer = handle.notice?.state;
  const answered: readonly ResultLine[] =
    answer?.status === "success" && answer.result?.operation === "accept-decision"
      ? answer.result.lines.map((line) => ({
          ref: line.orderItemRef,
          disposition: line.disposition,
          stock: line,
        }))
      : [];
  const results = listed.length > 0 ? listed : answered;

  const link = (controlId: string, text: string) => (
    <a className="underline" href={`#${controlId}`}>
      {text}
    </a>
  );
  const needs = {
    missing: copy.needInspection,
    again: copy.needInspectionAgain,
    review: copy.needInspectionReview,
  };
  const noReceipt = receipt?.kind !== "manual";

  return (
    <>
      {!gone && results.length > 0 && (
        <AcceptResult
          lines={results}
          nameOf={nameOf}
          places={seen}
          by={listed.length > 0 ? decidedBy : null}
          t={t}
        />
      )}
      {permitted && eligible && withheld && <p className="text-sm">{copy.withheld}</p>}
      {permitted && eligible && !withheld && gaps.length > 0 && (
        <div className="flex flex-col gap-1 text-sm">
          <p className="font-medium">{copy.needed}</p>
          <ul aria-label={copy.needed} className="flex flex-col gap-1">
            {gaps.map(({ line, gap }) => (
              <li key={line.orderItemRef}>
                {needs[gap].replace("{item}", lineText(nameOf(line.orderItemRef), line.quantity))}{" "}
                {canRecord.inspection &&
                  inspectable(returnRequest, line) &&
                  link(
                    inspectionControlId(returnRequest.id, line.orderItemRef),
                    copy.goToInspection,
                  )}
              </li>
            ))}
          </ul>
        </div>
      )}
      {permitted && eligible && !withheld && noReceipt && (
        <p className="text-muted-foreground text-sm">
          {receipt === null ? copy.needReceipt : copy.receiptAgain}{" "}
          {canRecord.receipt && link(receiveControlId(returnRequest.id), copy.goToReceipt)}
        </p>
      )}
      <OperationShell
        operation="accept-decision"
        handle={handle}
        t={t}
        headingId={headingId}
        panelHost={panelHost}
        eligible={eligible}
        visible={visible}
        recoveryExtra={
          gone || stored === null ? null : (
            <>
              {chosen(stored.lines, false)}
              {permitted && (
                <Button
                  ref={trigger}
                  type="button"
                  size="sm"
                  className="self-start"
                  disabled={!canResend}
                  onClick={confirmer.ask}
                >
                  {t.returnOps.sendAgain}
                </Button>
              )}
            </>
          )
        }
        overlay={
          <AcceptDialog
            opener={trigger}
            open={ticket !== null}
            onClose={confirmer.close}
            title={resending ? copy.resendTitle : copy.confirmTitle}
            description={resending ? copy.resendWarning : copy.confirmWarning}
            cancelLabel={t.returnOps.cancel}
            confirmLabel={
              handle.busy
                ? t.returnLifecycle.accepting
                : resending
                  ? t.returnOps.sendAgain
                  : t.returnLifecycle.acceptItems
            }
            pending={handle.busy}
            disabled={!confirmer.stands}
            refusal={refusal}
            onConfirm={confirm}
          >
            {ticket !== null && chosen(ticket.payload, !resending)}
          </AcceptDialog>
        }
      >
        {complete && (
          <form noValidate onSubmit={submit} className="flex flex-col gap-3">
            <p className="text-sm font-medium">{copy.title}</p>
            {Object.keys(errors).length > 0 && (
              <p role="alert" className="text-destructive text-sm">
                {copy.errorBanner}
              </p>
            )}
            {items.map((line, index) => (
              <AcceptLine
                key={line.orderItemRef}
                base={id}
                returnRequest={returnRequest}
                lineRef={line.orderItemRef}
                quantity={line.quantity}
                name={nameOf(line.orderItemRef)}
                chosen={draft[line.orderItemRef]}
                block={restockBlock(returnRequest, line, facts)}
                summary={summary[index]!}
                error={errors[line.orderItemRef]}
                disabled={handle.busy}
                onChange={(next) => {
                  setDraft((previous) => ({ ...previous, [line.orderItemRef]: next }));
                  setErrors({});
                }}
                t={t}
              />
            ))}
            <Button
              ref={trigger}
              type="submit"
              size="sm"
              className="self-start aria-disabled:opacity-50"
              disabled={!canSend && !handle.busy}
              aria-disabled={handle.busy || undefined}
            >
              {handle.busy ? t.returnLifecycle.accepting : t.returnLifecycle.acceptItems}
            </Button>
          </form>
        )}
      </OperationShell>
    </>
  );
}
