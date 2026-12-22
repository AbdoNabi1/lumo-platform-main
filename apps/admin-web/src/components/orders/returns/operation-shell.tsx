"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertTriangleIcon, CheckCircle2Icon } from "lucide-react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@platform/ui";
import type { Dictionary } from "@/messages/en";
import type { ReturnOperation } from "@/lib/returns/pending-operation";
import type { ReturnOperationHandle } from "./use-return-operation";

/**
 * Wave 3b-1b-3 — what surrounds every operation's form: the result (it stays until Dismiss), the panel of an attempt
 * that is not confirmed, the discard Dialog, and where focus goes when the form that had it is taken away.
 */
export function OperationShell({
  operation,
  handle,
  t,
  headingId,
  visible,
  onSendAgain,
  reenterHint,
  panelHost,
  eligible,
  notice: extra,
  children,
}: {
  readonly operation: ReturnOperation;
  readonly handle: ReturnOperationHandle;
  readonly t: Dictionary;
  /** A heading that stays on the page whatever the operation does. */
  readonly headingId: string;
  /** Whether the form may be shown at all (eligibility and role); results and panels show regardless. */
  readonly visible: boolean;
  /** Absent when this viewer may not send: the panel then only offers to check and to discard. */
  readonly onSendAgain?: () => void;
  readonly reenterHint?: string;
  /** Where the panel goes: above the return it belongs to. */
  readonly panelHost?: HTMLElement | null;
  /** When it turns false the control that had focus is usually gone. */
  readonly eligible?: boolean;
  /** Something to show beside the result (a link). */
  readonly notice?: ReactNode;
  readonly children: ReactNode;
}) {
  const { notice, unsettled, busy, discarding } = handle;
  const root = useRef<HTMLDivElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  const discard = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const discarded = useRef(false);
  const ops = t.returnOps;
  const startsOver = operation === "create" || operation === "accept-decision";
  const toHeading = () => document.getElementById(headingId)?.focus();

  // A success goes to the stable heading; a refusal to the first bad field, else to Dismiss when the control that
  // had focus is gone. Focus that moved to something else is left alone.
  useEffect(() => {
    if (notice === null) return;
    const active = document.activeElement;
    const lost = active === null || active === document.body || !active.isConnected;
    if (notice.tone === "success") {
      if (lost || root.current?.contains(active)) document.getElementById(headingId)?.focus();
      return;
    }
    const field = root.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    if (field) field.focus();
    else if (lost) dismiss.current?.focus();
  }, [notice, visible, eligible, headingId]);

  // A discard takes the panel (and maybe the whole owner) away: focus goes to the heading, not to the body.
  useEffect(() => {
    if (discarding === null && discarded.current) document.getElementById(headingId)?.focus();
  }, [discarding, headingId]);

  if (!visible && notice === null && unsettled === null && !busy) return null;

  const panel =
    unsettled === null || busy ? null : (
      <section
        aria-label={ops.recoveryTitle}
        className="border-warning bg-warning-subtle text-warning-subtle-foreground flex flex-col gap-2 rounded-xl border px-4 py-3 text-sm"
      >
        <p className="flex items-center gap-2 font-medium">
          <AlertTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
          {ops.recoveryTitle}
        </p>
        <p>
          {(unsettled.fingerprint === null ? ops.recoveryUnreadable : ops.recoveryBody).replace(
            "{what}",
            ops.what[operation],
          )}
        </p>
        {unsettled.fingerprint !== null && onSendAgain !== undefined && reenterHint && (
          <p>{reenterHint}</p>
        )}
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="outline" onClick={handle.check}>
            {ops.checkAgain}
          </Button>
          {unsettled.fingerprint !== null && onSendAgain !== undefined && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!handle.ready}
              onClick={onSendAgain}
            >
              {ops.sendAgain}
            </Button>
          )}
          <Button
            ref={discard}
            type="button"
            size="sm"
            variant="outline"
            onClick={() => {
              discarded.current = false;
              void handle.openDiscard();
            }}
          >
            {startsOver ? ops.startOver : ops.forget}
          </Button>
        </div>
      </section>
    );

  return (
    <div ref={root} className="flex flex-col gap-3">
      {panel !== null && (panelHost ? createPortal(panel, panelHost) : panel)}
      {handle.blocked !== null && (
        <p role="alert" className="text-destructive text-sm">
          {handle.blocked}
        </p>
      )}
      {notice !== null && (
        <div
          role={notice.tone === "error" ? "alert" : "status"}
          className={
            notice.tone === "error"
              ? "text-destructive flex flex-wrap items-center gap-2 text-sm"
              : "flex flex-wrap items-center gap-2 text-sm font-medium"
          }
        >
          {notice.tone === "error" ? (
            <AlertTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
          ) : (
            <CheckCircle2Icon aria-hidden="true" className="size-4 shrink-0" />
          )}
          <span>{notice.text}</span>
          {extra}
          <Button
            ref={dismiss}
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => {
              toHeading();
              handle.dismiss();
            }}
          >
            {ops.dismiss}
          </Button>
        </div>
      )}
      {visible && children}
      <Dialog open={discarding !== null} onOpenChange={(open) => !open && handle.cancelDiscard()}>
        <DialogContent
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancel.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (discarded.current || discard.current === null) toHeading();
            else discard.current.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{startsOver ? ops.startOverTitle : ops.forgetTitle}</DialogTitle>
            <DialogDescription>{ops.discardWarning}</DialogDescription>
          </DialogHeader>
          {discarding?.changed && (
            <p role="alert" className="text-destructive text-sm">
              {ops.changed}
            </p>
          )}
          <DialogFooter>
            <Button ref={cancel} type="button" variant="outline" onClick={handle.cancelDiscard}>
              {ops.cancel}
            </Button>
            <Button
              type="button"
              variant="destructive"
              onClick={() => {
                // set before the dialog closes: its close handler decides where focus goes
                discarded.current = true;
                void handle.confirmDiscard().then((done) => {
                  discarded.current = done;
                });
              }}
            >
              {startsOver ? ops.startOver : ops.forget}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
