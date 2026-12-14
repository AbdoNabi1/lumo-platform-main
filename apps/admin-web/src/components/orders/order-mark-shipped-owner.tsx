"use client";

import { useCallback, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import type { Dictionary } from "@/messages/en";
import { MarkShippedDialog } from "./mark-shipped-dialog";

/**
 * A "Mark as shipped" CLIENT owner that a server card always renders for staff who may ship. The server
 * re-reads the order and its fulfilments after every mark-shipped outcome — refusals included — so what it
 * knows (`eligible`, even the fulfilment id when that read fails) changes under a hand-off in progress. That
 * only decides whether a NEW hand-off may start. The dialog it holds (request, draft, refusal, success focus)
 * is keyed to the fulfilment it was opened for and stays mounted for as long as it has anything open, in
 * flight, refused or recorded; ineligible and idle, the whole owner renders nothing.
 *
 * Two hosts (wave 3b-1b-2):
 * - the per-fulfilment cards on the order page mount ONE owner per fulfilment with `embedded` (no card of its
 *   own) and `key={fulfillment.id}`: its identity is that id for its whole life, so a refresh or a newly
 *   created fulfilment can never retarget an open dialog;
 * - the legacy "Ship it yourself" card (an old API: one fulfilment, read through the singular route) keeps its
 *   card and follows the fulfilment it was last told about.
 *
 * Permissions and the actual refusal stay with the server: `eligible` is computed there, never here.
 */
export function OrderMarkShippedOwner({
  orderId,
  fulfillmentOrderId,
  eligible,
  focusAfterSuccessId,
  embedded = false,
  onLiveChange,
  t,
}: {
  readonly orderId: string;
  /** The fulfillment as last read; null when that read failed (an owner already open keeps its own). */
  readonly fulfillmentOrderId: string | null;
  readonly eligible: boolean;
  /** A control on the page that stays after the hand-off (the fulfillment card's heading). */
  readonly focusAfterSuccessId: string;
  /** Render the dialog control alone, without the "Ship it yourself" card around it. */
  readonly embedded?: boolean;
  /** Tells the host whether this owner still has something to show or finish (keep it mounted). */
  readonly onLiveChange?: (live: boolean) => void;
  readonly t: Dictionary;
}) {
  // The fulfillment this owner was opened for: a failed re-read (null) must not make it forget.
  const [identity, setIdentity] = useState(fulfillmentOrderId);
  if (fulfillmentOrderId !== null && fulfillmentOrderId !== identity) {
    setIdentity(fulfillmentOrderId);
  }
  const [live, setLive] = useState(false);
  const handleLive = useCallback(
    (value: boolean) => {
      setLive(value);
      onLiveChange?.(value);
    },
    [onLiveChange],
  );

  if (identity === null || !(eligible || live)) return null;

  const dialog = (
    <MarkShippedDialog
      key={identity}
      orderId={orderId}
      fulfillmentOrderId={identity}
      focusAfterSuccessId={focusAfterSuccessId}
      eligible={eligible}
      onLiveChange={handleLive}
      t={t}
    />
  );
  if (embedded) return dialog;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.fulfillmentLifecycle.orderCardTitle}</CardTitle>
        {eligible && (
          <p className="text-muted-foreground text-sm">
            {t.fulfillmentLifecycle.markShippedOrderHint}
          </p>
        )}
      </CardHeader>
      <CardContent>{dialog}</CardContent>
    </Card>
  );
}
