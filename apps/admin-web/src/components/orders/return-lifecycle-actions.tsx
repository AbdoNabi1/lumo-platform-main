"use client";

import { useActionState, useId, type ReactNode } from "react";
import { Button, Card, CardContent, CardHeader, CardTitle, Input, Label } from "@platform/ui";
import { resolveReturnAction } from "@/app/orders/[orderId]/returns/actions";
import type { FormState } from "@/lib/api/mutation";
import type { ReturnActionState } from "@/lib/returns/action-state";
import type { Dictionary } from "@/messages/en";

const INITIAL_STATE: ReturnActionState = { status: "idle" };

function FormError({ state }: { readonly state: FormState }) {
  if (state.status !== "error") return null;
  return (
    <p role="alert" className="text-destructive text-xs">
      {state.message}
    </p>
  );
}

/** items_accepted → refund_requested/replacement_requested/repair_requested (`POST /returns/:returnId/resolution`). */
function ResolutionForm({
  orderId,
  returnId,
  t,
}: {
  readonly orderId: string;
  readonly returnId: string;
  readonly t: Dictionary;
}) {
  const [state, formAction, isPending] = useActionState(resolveReturnAction, INITIAL_STATE);
  const formId = useId();
  const fieldErrors = state.status === "error" ? state.fieldErrors : {};

  return (
    <form action={formAction} className="flex flex-col items-start gap-2">
      <input type="hidden" name="orderId" value={orderId} />
      <input type="hidden" name="returnId" value={returnId} />
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${formId}-outcome`} className="text-muted-foreground text-xs">
            {t.returnLifecycle.resolutionOutcomeLabel}
          </Label>
          <select
            id={`${formId}-outcome`}
            name="outcome"
            aria-invalid={fieldErrors["outcome"] !== undefined || undefined}
            className="border-input bg-card text-foreground hover:border-foreground/40 duration-(--duration-fast) h-9 rounded-xl border px-3.5 text-sm transition-colors ease-out"
          >
            <option value="refund">{t.returnLifecycle.resolutionOutcomeRefund}</option>
            <option value="replacement">{t.returnLifecycle.resolutionOutcomeReplacement}</option>
            <option value="repair">{t.returnLifecycle.resolutionOutcomeRepair}</option>
          </select>
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${formId}-amountMinor`} className="text-muted-foreground text-xs">
            {t.returnLifecycle.resolutionAmountLabel}
          </Label>
          <Input
            id={`${formId}-amountMinor`}
            name="amountMinor"
            inputMode="numeric"
            className="h-8 w-32 text-xs"
            aria-invalid={fieldErrors["amountMinor"] !== undefined || undefined}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${formId}-currency`} className="text-muted-foreground text-xs">
            {t.returnLifecycle.resolutionCurrencyLabel}
          </Label>
          <Input
            id={`${formId}-currency`}
            name="currency"
            maxLength={3}
            className="h-8 w-16 text-xs"
          />
        </div>
        <Button type="submit" size="sm" loading={isPending} disabled={isPending}>
          {isPending ? t.returnLifecycle.resolving : t.returnLifecycle.resolve}
        </Button>
      </div>
      <FormError state={state} />
    </form>
  );
}

/**
 * The form wave 3b-1b-3 (T4b-2) still has to replace: resolution. It posts no version or key, so the server action
 * refuses it with "reload the page" and calls nothing. Every other operation lives in `components/orders/returns/`.
 */
export function ReturnLifecycleActions({
  orderId,
  returnId,
  status,
  t,
}: {
  readonly orderId: string;
  readonly returnId: string;
  readonly status: string;
  readonly t: Dictionary;
}) {
  let body: ReactNode = null;
  if (status === "items_accepted") {
    body = <ResolutionForm orderId={orderId} returnId={returnId} t={t} />;
  }

  if (body === null) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.returnLifecycle.title}</CardTitle>
      </CardHeader>
      <CardContent>{body}</CardContent>
    </Card>
  );
}
