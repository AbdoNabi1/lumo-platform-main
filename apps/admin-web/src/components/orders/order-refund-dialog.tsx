"use client";

import { startTransition, useActionState, useEffect, useRef, useState } from "react";
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@platform/ui";
import { refundOrderAction } from "@/app/orders/actions";
import type { FormState } from "@/lib/api/mutation";
import type { Dictionary } from "@/messages/en";

const INITIAL_STATE: FormState = { status: "idle" };

/**
 * A refund, behind the repo's real confirm `Dialog` (the pattern of `collection-delete-dialog.tsx`): a
 * title, a described warning (`description` — the whole question, amount and the cash / manual lines
 * included, built by the caller), initial focus on Cancel (never on the money button), Escape and
 * Cancel close it and dispatch nothing, and focus returns to the trigger, which stays mounted.
 *
 * The in-flight refund is owned HERE, outside the dialog content: confirming dispatches
 * `refundOrderAction` once from this component's `useActionState`, so dismissing the dialog while the
 * request runs does not cancel it, repeated activation cannot dispatch a second one (the confirm button
 * and the trigger both refuse while it is pending), and its settlement closes only this dialog. A
 * refusal is shown under the trigger, where it survives the dialog closing.
 */
export function OrderRefundDialog({
  orderId,
  description,
  enabled = true,
  triggerLabel,
  triggerVariant = "outline",
  triggerSize,
  disabledReason,
  t,
}: {
  readonly orderId: string;
  /** The warning the dialog describes: the whole question, built by the caller. */
  readonly description: string;
  /** False: the trigger is shown but disabled (the header's "cannot refund yet"). */
  readonly enabled?: boolean;
  readonly triggerLabel: string;
  readonly triggerVariant?: "outline" | "destructive";
  readonly triggerSize?: "sm";
  /** The tooltip a disabled trigger carries. */
  readonly disabledReason?: string;
  readonly t: Dictionary;
}) {
  const k = t.orderRefundDialog;
  const [state, formAction, isPending] = useActionState(refundOrderAction, INITIAL_STATE);
  const [open, setOpen] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  // Set the moment the refund is dispatched; cleared (and the dialog closed) when it settles.
  const dispatched = useRef(false);
  const wasPending = useRef(false);

  useEffect(() => {
    if (isPending) {
      wasPending.current = true;
    } else if (wasPending.current) {
      wasPending.current = false;
      dispatched.current = false;
      setOpen(false);
    }
  }, [isPending]);

  const confirm = () => {
    if (dispatched.current || isPending) return;
    dispatched.current = true;
    const data = new FormData();
    data.set("orderId", orderId);
    startTransition(() => formAction(data));
  };

  return (
    <div className="flex flex-col items-start gap-1">
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>
          <Button
            type="button"
            variant={triggerVariant}
            size={triggerSize}
            disabled={!enabled}
            aria-disabled={isPending || undefined}
            className="aria-disabled:opacity-50"
            title={enabled ? undefined : disabledReason}
            onClick={(event) => {
              // Pending: the one in-flight refund is not reopened for a second one.
              if (isPending) event.preventDefault();
            }}
          >
            {isPending ? t.orderLifecycle.refunding : triggerLabel}
          </Button>
        </DialogTrigger>
        <DialogContent
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            cancel.current?.focus();
          }}
        >
          <DialogHeader>
            <DialogTitle>{k.title}</DialogTitle>
            <DialogDescription className="whitespace-pre-line">{description}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button ref={cancel} type="button" variant="outline" onClick={() => setOpen(false)}>
              {k.cancel}
            </Button>
            <Button
              type="button"
              variant="destructive"
              loading={isPending}
              disabled={isPending}
              onClick={confirm}
            >
              {isPending ? t.orderLifecycle.refunding : k.confirm}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {state.status === "error" && (
        <p role="alert" className="text-destructive text-xs">
          {state.message}
        </p>
      )}
    </div>
  );
}
