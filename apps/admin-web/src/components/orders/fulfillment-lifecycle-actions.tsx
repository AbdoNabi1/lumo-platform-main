"use client";

import { useActionState, useCallback, useId, useState, type ReactNode } from "react";
import { Button, Card, CardContent, CardHeader, CardTitle, Input, Label } from "@platform/ui";
import {
  advanceFulfillmentAction,
  recordFulfillmentWebhookAction,
  reserveFulfillmentAction,
} from "@/app/orders/[orderId]/fulfillment/actions";
import type { FormState } from "@/lib/api/mutation";
import { FULFILLMENT_UI_VERSION, FULFILLMENT_UI_VERSION_FIELD } from "@/lib/fulfillment/ui-version";
import {
  advanceableFulfillmentStatusesFrom,
  canMarkShippedFrom,
  canRecordFulfillmentWebhookFrom,
  canReserveFrom,
} from "@/lib/fulfillment-lifecycle";
import type { Dictionary } from "@/messages/en";
import { MarkShippedDialog } from "./mark-shipped-dialog";

const INITIAL_STATE: FormState = { status: "idle" };

/** The Actions card's heading: it stays mounted after a hand-off, so focus can rest there. */
const FULFILLMENT_ACTIONS_HEADING_ID = "fulfillment-actions-heading";

function FormError({ state }: { readonly state: FormState }) {
  if (state.status !== "error") return null;
  return (
    <p role="alert" className="text-destructive text-xs">
      {state.message}
    </p>
  );
}

/** `created`/`failed` → `reservation_requested` (`POST /fulfillments/:id/reserve`, no body). */
function ReserveForm({
  orderId,
  fulfillmentOrderId,
  t,
}: {
  readonly orderId: string;
  readonly fulfillmentOrderId: string;
  readonly t: Dictionary;
}) {
  const [state, formAction, isPending] = useActionState(reserveFulfillmentAction, INITIAL_STATE);

  return (
    <form action={formAction} className="flex flex-col items-start gap-1">
      <input type="hidden" name="orderId" value={orderId} />
      <input type="hidden" name="fulfillmentOrderId" value={fulfillmentOrderId} />
      <input type="hidden" name={FULFILLMENT_UI_VERSION_FIELD} value={FULFILLMENT_UI_VERSION} />
      <Button type="submit" size="sm" loading={isPending} disabled={isPending}>
        {isPending ? t.fulfillmentLifecycle.reserving : t.fulfillmentLifecycle.reserve}
      </Button>
      <FormError state={state} />
    </form>
  );
}

/** Records a carrier webhook (`POST /fulfillments/:id/webhook`) — offered at any non-terminal status, not tied to one transition. */
function WebhookForm({
  orderId,
  fulfillmentOrderId,
  t,
}: {
  readonly orderId: string;
  readonly fulfillmentOrderId: string;
  readonly t: Dictionary;
}) {
  const [state, formAction, isPending] = useActionState(
    recordFulfillmentWebhookAction,
    INITIAL_STATE,
  );
  const formId = useId();
  const fieldErrors = state.status === "error" ? state.fieldErrors : {};

  return (
    <form action={formAction} className="flex flex-col items-start gap-2">
      <input type="hidden" name="orderId" value={orderId} />
      <input type="hidden" name="fulfillmentOrderId" value={fulfillmentOrderId} />
      <input type="hidden" name={FULFILLMENT_UI_VERSION_FIELD} value={FULFILLMENT_UI_VERSION} />
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${formId}-carrier`} className="text-muted-foreground text-xs">
            {t.fulfillmentLifecycle.webhookCarrierLabel}
          </Label>
          <Input
            id={`${formId}-carrier`}
            name="carrier"
            className="h-8 text-xs"
            aria-invalid={fieldErrors["carrier"] !== undefined || undefined}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${formId}-eventId`} className="text-muted-foreground text-xs">
            {t.fulfillmentLifecycle.webhookEventIdLabel}
          </Label>
          <Input
            id={`${formId}-eventId`}
            name="eventId"
            className="h-8 text-xs"
            aria-invalid={fieldErrors["eventId"] !== undefined || undefined}
          />
        </div>
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${formId}-kind`} className="text-muted-foreground text-xs">
            {t.fulfillmentLifecycle.webhookKindLabel}
          </Label>
          <Input
            id={`${formId}-kind`}
            name="kind"
            className="h-8 text-xs"
            aria-invalid={fieldErrors["kind"] !== undefined || undefined}
          />
        </div>
        <Button type="submit" size="sm" variant="outline" loading={isPending} disabled={isPending}>
          {isPending
            ? t.fulfillmentLifecycle.recordingWebhook
            : t.fulfillmentLifecycle.recordWebhook}
        </Button>
      </div>
      <FormError state={state} />
    </form>
  );
}

/** The generic "advance to…" fallback (`POST /fulfillments/:id/transitions`). */
function AdvanceForm({
  orderId,
  fulfillmentOrderId,
  statuses,
  t,
}: {
  readonly orderId: string;
  readonly fulfillmentOrderId: string;
  readonly statuses: readonly string[];
  readonly t: Dictionary;
}) {
  const [state, formAction, isPending] = useActionState(advanceFulfillmentAction, INITIAL_STATE);
  const formId = useId();

  return (
    <form action={formAction} className="flex flex-col items-start gap-1">
      <input type="hidden" name="orderId" value={orderId} />
      <input type="hidden" name="fulfillmentOrderId" value={fulfillmentOrderId} />
      <input type="hidden" name={FULFILLMENT_UI_VERSION_FIELD} value={FULFILLMENT_UI_VERSION} />
      <div className="flex items-end gap-2">
        <div className="flex flex-col gap-1">
          <Label htmlFor={`${formId}-toStatus`} className="text-muted-foreground text-xs">
            {t.fulfillmentLifecycle.advanceToLabel}
          </Label>
          <select
            id={`${formId}-toStatus`}
            name="toStatus"
            className="border-input bg-card text-foreground hover:border-foreground/40 duration-(--duration-fast) h-9 rounded-xl border px-3.5 text-sm transition-colors ease-out"
          >
            {statuses.map((status) => (
              <option key={status} value={status}>
                {(t.fulfillmentStatus as Record<string, string>)[status] ?? status}
              </option>
            ))}
          </select>
        </div>
        <Button type="submit" size="sm" variant="outline" loading={isPending} disabled={isPending}>
          {isPending ? t.fulfillmentLifecycle.advancing : t.fulfillmentLifecycle.advance}
        </Button>
      </div>
      <FormError state={state} />
    </form>
  );
}

/**
 * The fulfillment detail screen's gated write actions (T5.4). Unlike Returns' exact one-status-
 * one-action split, several of these can co-render at the same status (`lib/fulfillment-
 * lifecycle.ts`'s doc comment explains why): `Reserve` at `created`/`failed`, the "Mark as shipped"
 * dialog at the seven statuses before a carrier label exists (only for staff who may ship — a
 * viewer sees no such control), the generic advance dropdown whenever a residual
 * (dedicated-uncovered) target exists, and the webhook recorder at any non-terminal status. Renders
 * nothing at all when none of them apply (only the terminal `closed` status).
 *
 * The page re-reads after EVERY mark-shipped outcome, refusals included, so the `status` / order flags
 * seen here change under a hand-off in progress. They therefore gate only whether a NEW hand-off may
 * start (`markShippedEligible`); the dialog — which owns the request, the draft, the refusal and the
 * success focus — stays mounted for as long as it has anything open, in flight, refused or recorded, and
 * so does this card (its heading is the stable focus target after a hand-off).
 */
export function FulfillmentLifecycleActions({
  orderId,
  fulfillmentOrderId,
  status,
  canMarkShipped,
  canManage,
  orderAllowsShipping = true,
  t,
}: {
  readonly orderId: string;
  readonly fulfillmentOrderId: string;
  readonly status: string;
  /** `fulfillment:ship` (operator, admin): decided on the server from the session's role. */
  readonly canMarkShipped: boolean;
  /** `fulfillment:update` (operator, admin) — reserve, advance and record a webhook: decided on the server, a viewer sees none. */
  readonly canManage: boolean;
  /** The order is not over or fully refunded (decided on the server); gates only a NEW hand-off. */
  readonly orderAllowsShipping?: boolean;
  readonly t: Dictionary;
}) {
  // Once a hand-off has been opened here the card stays, so its heading can take focus afterwards.
  const [engaged, setEngaged] = useState(false);
  const onLiveChange = useCallback((live: boolean) => {
    if (live) setEngaged(true);
  }, []);

  const markShippedEligible = orderAllowsShipping && canMarkShippedFrom(status);
  const sections: ReactNode[] = [];
  if (canManage && canReserveFrom(status)) {
    sections.push(
      <ReserveForm key="reserve" orderId={orderId} fulfillmentOrderId={fulfillmentOrderId} t={t} />,
    );
  }
  // Mounted while a new hand-off is allowed OR one has been opened here (it may still be open, in
  // flight, refused or recorded): the latest read never takes that owner away.
  if (canMarkShipped && (markShippedEligible || engaged)) {
    sections.push(
      <MarkShippedDialog
        key={`mark-shipped-${fulfillmentOrderId}`}
        orderId={orderId}
        fulfillmentOrderId={fulfillmentOrderId}
        focusAfterSuccessId={FULFILLMENT_ACTIONS_HEADING_ID}
        eligible={markShippedEligible}
        onLiveChange={onLiveChange}
        t={t}
      />,
    );
  }
  const advanceTargets = canManage ? advanceableFulfillmentStatusesFrom(status) : [];
  if (advanceTargets.length > 0) {
    sections.push(
      <AdvanceForm
        key="advance"
        orderId={orderId}
        fulfillmentOrderId={fulfillmentOrderId}
        statuses={advanceTargets}
        t={t}
      />,
    );
  }
  if (canManage && canRecordFulfillmentWebhookFrom(status)) {
    sections.push(
      <WebhookForm key="webhook" orderId={orderId} fulfillmentOrderId={fulfillmentOrderId} t={t} />,
    );
  }

  if (sections.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle id={FULFILLMENT_ACTIONS_HEADING_ID} tabIndex={-1} className="outline-none">
          {t.fulfillmentLifecycle.title}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">{sections}</CardContent>
    </Card>
  );
}
