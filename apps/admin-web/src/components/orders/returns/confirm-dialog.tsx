"use client";

import { useEffect, useRef, type FormEvent, type ReactNode } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@platform/ui";

/**
 * Wave 3b-1b-3 — the one confirm before something that cannot be taken back. It owns no request: Cancel and Escape
 * close it while one is out. It starts on Cancel, moves focus back to Cancel before the confirm button can be
 * disabled under it, and takes a refusal inside, focused.
 */
export function ConfirmDialog({
  open,
  onClose,
  onClosed,
  title,
  description,
  cancelLabel,
  confirmLabel,
  pending = false,
  disabled = false,
  refusal,
  onConfirm,
  children,
}: {
  readonly open: boolean;
  /** Cancel, Escape or the close button. */
  readonly onClose: () => void;
  /** Where focus goes once the dialog is gone. */
  readonly onClosed: () => void;
  readonly title: string;
  readonly description: string;
  readonly cancelLabel: string;
  readonly confirmLabel: string;
  readonly pending?: boolean;
  readonly disabled?: boolean;
  /** Said inside, as an alert. */
  readonly refusal: string | null;
  readonly onConfirm: () => void;
  readonly children?: ReactNode;
}) {
  const cancel = useRef<HTMLButtonElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    if (open && refusal !== null) alert.current?.focus();
  }, [open, refusal]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    // first: a disabled control that holds focus drops it, and a modal must not lose it
    cancel.current?.focus();
    onConfirm();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancel.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          onClosed();
        }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <form onSubmit={submit} className="flex flex-col gap-4">
          {children}
          {refusal !== null && (
            <p ref={alert} role="alert" tabIndex={-1} className="text-destructive text-sm">
              {refusal}
            </p>
          )}
          <DialogFooter>
            <Button ref={cancel} type="button" variant="outline" onClick={onClose}>
              {cancelLabel}
            </Button>
            <Button type="submit" variant="destructive" loading={pending} disabled={disabled}>
              {confirmLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
