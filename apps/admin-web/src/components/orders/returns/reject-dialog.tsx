"use client";

import { useContext, useRef, type ReactNode } from "react";
import { Button } from "@platform/ui";
import { ConfirmDialog } from "./confirm-dialog";
import { CloseFocusContext } from "./operation-shell";

/**
 * Wave 3b-1b-3 — the button of a rejection and its confirm. The first press only asks; nothing is sent until the
 * dialog's own button. While the request is out the button stays focusable and opens nothing.
 */
export function RejectDialog({
  open,
  setOpen,
  offered,
  busy,
  ready,
  label,
  title,
  description,
  cancelLabel,
  confirmLabel,
  disabled,
  refusal,
  onConfirm,
  children,
}: {
  readonly open: boolean;
  readonly setOpen: (open: boolean) => void;
  /** The button is on screen. */
  readonly offered: boolean;
  readonly busy: boolean;
  readonly ready: boolean;
  readonly label: string;
  readonly title: string;
  readonly description: string;
  readonly cancelLabel: string;
  readonly confirmLabel: string;
  /** Nothing can be sent now; the dialog may still be read. */
  readonly disabled: boolean;
  readonly refusal: string | null;
  readonly onConfirm: () => void;
  readonly children?: ReactNode;
}) {
  const trigger = useRef<HTMLButtonElement>(null);
  const closeFocus = useContext(CloseFocusContext);

  return (
    <>
      {offered && (
        <Button
          ref={trigger}
          type="button"
          size="sm"
          variant="destructive"
          className="self-start aria-disabled:opacity-50"
          disabled={!ready && !busy}
          aria-disabled={busy || undefined}
          onClick={() => {
            if (!busy) setOpen(true);
          }}
        >
          {label}
        </Button>
      )}
      <ConfirmDialog
        open={open}
        onClose={() => setOpen(false)}
        onClosed={() => closeFocus(trigger.current)}
        title={title}
        description={description}
        cancelLabel={cancelLabel}
        confirmLabel={confirmLabel}
        pending={busy}
        disabled={disabled}
        refusal={refusal}
        onConfirm={onConfirm}
      >
        {children}
      </ConfirmDialog>
    </>
  );
}
