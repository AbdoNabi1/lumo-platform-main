"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { AlertTriangleIcon, CheckCircle2Icon } from "lucide-react";
import { Button } from "@platform/ui";
import type { Dictionary } from "@/messages/en";
import type { ReturnOperation } from "@/lib/returns/pending-operation";
import { ConfirmDialog } from "./confirm-dialog";
import { RETURNS_TITLE_ID } from "./page-title";
import type { Unsettled } from "./unsettled";
import type { ReturnOperationHandle } from "./use-return-operation";

/** A return's card listens here: it is kept while any of its owners has something outstanding. */
export const OutstandingContext = createContext<((owner: string, value: boolean) => void) | null>(
  null,
);

/** For a dialog inside an operation's form: focus back to what opened it, else to what is left of the operation. */
export const CloseFocusContext = createContext<(opener: HTMLElement | null) => void>(() => {});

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
  reenterHint,
  panelHost,
  eligible,
  notice: extra,
  subject,
  recoveryExtra,
  overlay,
  noticeId,
  children,
}: {
  readonly operation: ReturnOperation;
  readonly handle: ReturnOperationHandle;
  readonly t: Dictionary;
  /** A heading that stays on the page whatever the operation does. */
  readonly headingId: string;
  /** Whether the form may be shown at all (eligibility and role); results and panels show regardless. */
  readonly visible: boolean;
  /** How to send the same again, said only while the form can do it. */
  readonly reenterHint?: string;
  /** Where the panel goes: above the return it belongs to. */
  readonly panelHost?: HTMLElement | null;
  /** When it turns false the control that had focus is usually gone. */
  readonly eligible?: boolean;
  /** Something to show beside the result (a link). */
  readonly notice?: ReactNode;
  /** Which line an operation of one line is about. */
  readonly subject?: { readonly text: string; readonly label: ReactNode };
  /** More of an unsettled attempt, inside its panel. */
  readonly recoveryExtra?: ReactNode;
  /** A dialog of this operation: it stays while the form is hidden. */
  readonly overlay?: ReactNode;
  /** For a field that the notice describes. */
  readonly noticeId?: string;
  readonly children: ReactNode;
}) {
  const { notice, unsettled, busy, discarding, problem, hold } = handle;
  const root = useRef<HTMLDivElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  const discard = useRef<HTMLButtonElement>(null);
  const discarded = useRef(false);
  /** The Check again button that was pressed, until what it found has been followed. */
  const checked = useRef<HTMLElement | null>(null);
  const ops = t.returnOps;
  const startsOver = operation === "create" || operation === "accept-decision";
  const toHeading = useCallback(
    () =>
      (document.getElementById(headingId) ?? document.getElementById(RETURNS_TITLE_ID))?.focus(),
    [headingId],
  );
  const report = useContext(OutstandingContext);
  const owner = useId();
  const { outstanding } = handle;
  useLayoutEffect(() => {
    if (report === null || !outstanding) return;
    report(owner, true);
    return () => report(owner, false);
  }, [report, owner, outstanding]);

  // A success goes to the stable heading; a refusal to the first bad field, else to Dismiss when the control that
  // had focus is gone. Focus that moved to something else is left alone.
  useEffect(() => {
    if (notice === null) return;
    // while a dialog is open focus is its own: it says the refusal itself, and decides on close
    if (document.querySelector('[role="dialog"]') !== null) return;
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

  const closeFocus = (opener: HTMLElement | null) => {
    // the answer can land between the dialog's end and this call, and has then placed focus already
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const usable = opener?.isConnected && !(opener as HTMLButtonElement).disabled;
    if (notice?.tone !== "success" && usable) opener?.focus();
    else if (notice?.tone === "error" && dismiss.current !== null) dismiss.current.focus();
    else toHeading();
  };

  // A discard takes the panel (and maybe the whole owner) away: focus goes to the heading, not to the body.
  useEffect(() => {
    if (discarding === null && discarded.current) document.getElementById(headingId)?.focus();
  }, [discarding, headingId]);

  // Check again may take its panel away: the same, for whoever pressed it
  useLayoutEffect(() => {
    if (checked.current === null || unsettled !== null || hold !== null) return;
    checked.current = null;
    const active = document.activeElement;
    if (active === null || active === document.body) toHeading();
  }, [unsettled, hold, toHeading]);
  // or the whole owner goes with it in the same step
  useLayoutEffect(
    () => () => {
      const pressed = checked.current;
      const active = document.activeElement;
      if (pressed !== null && (active === pressed || active === document.body))
        document.getElementById(RETURNS_TITLE_ID)?.focus();
    },
    [],
  );

  const nothing = notice === null && unsettled === null && problem === null && hold === null;
  if (!visible && nothing && !busy) return null;

  const discardText = {
    denied: ops.discardDenied,
    unchecked: ops.discardUnchecked,
  };

  /** What the panel can honestly say about the attempt. */
  const about = (now: Unsettled) => {
    if (now.observed.kind === "invalid") return ops.recoveryUnreadable;
    if (handle.drift === "changed") return ops.recoveryChanged;
    if (handle.drift === "unverified") return ops.recoveryUnverified;
    if (now.denial === "unchecked") return ops.recoveryUnchecked;
    return now.denial === "denied" ? ops.recoveryDenied : ops.recoveryBody;
  };

  const panelClass =
    "border-warning bg-warning-subtle text-warning-subtle-foreground flex flex-col gap-2 rounded-xl border px-4 py-3 text-sm";
  const checkAgain = (
    <Button
      type="button"
      size="sm"
      variant="outline"
      onClick={(event) => {
        checked.current = event.currentTarget;
        handle.check();
      }}
    >
      {ops.checkAgain}
    </Button>
  );
  // final and still saved: only clearing it is left, and a settled matter is not said to have been done
  const holdTitle = hold === "success" ? ops.provenTitle : ops.settledTitle;
  const holdPanel =
    hold === null ? null : (
      <section aria-label={holdTitle} className={panelClass}>
        <p className="flex items-center gap-2 font-medium">
          <AlertTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
          {holdTitle}
        </p>
        {subject !== undefined && <p>{subject.label}</p>}
        <p>{ops.provenBody}</p>
        <div className="flex flex-wrap gap-2">{checkAgain}</div>
      </section>
    );

  // a plain denial names no earlier attempt: it is a saved request, no more
  const heading = unsettled?.denial ? ops.deniedTitle : ops.recoveryTitle;
  const recoveryPanel =
    unsettled === null || busy ? null : (
      <section
        aria-label={subject === undefined ? heading : `${heading}: ${subject.text}`}
        className={panelClass}
      >
        <p className="flex items-center gap-2 font-medium">
          <AlertTriangleIcon aria-hidden="true" className="size-4 shrink-0" />
          {heading}
        </p>
        {subject !== undefined && <p>{subject.label}</p>}
        <p>{about(unsettled).replace("{what}", ops.what[operation])}</p>
        {handle.recovering && handle.ready && visible && reenterHint && <p>{reenterHint}</p>}
        {recoveryExtra}
        <div className="flex flex-wrap gap-2">
          {checkAgain}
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

  const panel = holdPanel ?? recoveryPanel;

  return (
    <div ref={root} className="flex flex-col gap-3">
      {panel !== null && (panelHost ? createPortal(panel, panelHost) : panel)}
      {handle.blocked !== null && (
        <p role="alert" className="text-destructive text-sm">
          {handle.blocked}
        </p>
      )}
      {problem !== null && (
        <p role="status" className="text-destructive text-sm">
          {problem}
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
          {subject !== undefined && <span className="font-medium">{subject.label}</span>}
          <span id={noticeId}>{notice.text}</span>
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
      <CloseFocusContext.Provider value={closeFocus}>
        {visible && children}
        {overlay}
      </CloseFocusContext.Provider>
      <ConfirmDialog
        open={discarding !== null}
        onClose={handle.cancelDiscard}
        onClosed={() => {
          if (discarded.current || discard.current === null) toHeading();
          else discard.current.focus();
        }}
        title={startsOver ? ops.startOverTitle : ops.forgetTitle}
        description={
          handle.discardOfDenial ? discardText[handle.discardOfDenial] : ops.discardWarning
        }
        cancelLabel={ops.cancel}
        confirmLabel={startsOver ? ops.startOver : ops.forget}
        refusal={discarding?.changed ? ops.changed : null}
        onConfirm={() => {
          // known before the dialog closes: its close handler decides where focus goes
          discarded.current = handle.confirmDiscard();
        }}
      />
    </div>
  );
}
