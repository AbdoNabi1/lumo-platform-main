"use client";

import { useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import type { Dictionary } from "@/messages/en";
import { MarkShippedDialog } from "./mark-shipped-dialog";

/**
 * The order page's "Ship it yourself" card, as a CLIENT owner that the server card
 * (`OrderMarkShippedCard`) always renders for staff who may ship. The server re-reads the order and its
 * fulfillment after every mark-shipped outcome — refusals included — so what it knows (`eligible`, even
 * the fulfillment id when that read fails) changes under a hand-off in progress. That only decides whether
 * a NEW hand-off may start. The dialog it holds (request, draft, refusal, success focus) is keyed to the
 * fulfillment it was opened for and stays mounted for as long as it has anything open, in flight, refused
 * or recorded; ineligible and idle, the whole card renders nothing.
 *
 * Permissions and the actual refusal stay with the server: `eligible` is computed there, never here.
 */
export function OrderMarkShippedOwner({
  orderId,
  fulfillmentOrderId,
  eligible,
  focusAfterSuccessId,
  t,
}: {
  readonly orderId: string;
  /** The fulfillment as last read; null when that read failed (an owner already open keeps its own). */
  readonly fulfillmentOrderId: string | null;
  readonly eligible: boolean;
  /** A control on the page that stays after the hand-off (the fulfillment card's heading). */
  readonly focusAfterSuccessId: string;
  readonly t: Dictionary;
}) {
  // The fulfillment this owner was opened for: a failed re-read (null) must not make it forget.
  const [identity, setIdentity] = useState(fulfillmentOrderId);
  if (fulfillmentOrderId !== null && fulfillmentOrderId !== identity) {
    setIdentity(fulfillmentOrderId);
  }
  const [live, setLive] = useState(false);

  if (identity === null || !(eligible || live)) return null;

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
      <CardContent>
        <MarkShippedDialog
          key={identity}
          orderId={orderId}
          fulfillmentOrderId={identity}
          focusAfterSuccessId={focusAfterSuccessId}
          eligible={eligible}
          onLiveChange={setLive}
          t={t}
        />
      </CardContent>
    </Card>
  );
}
