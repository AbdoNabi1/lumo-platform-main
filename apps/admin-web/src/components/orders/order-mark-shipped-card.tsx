import { Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import { fetchFulfillmentByOrder } from "@/lib/api/fulfillment";
import { canMarkShippedFrom } from "@/lib/fulfillment-lifecycle";
import type { Dictionary } from "@/messages/en";
import { MarkShippedDialog } from "./mark-shipped-dialog";
import { ORDER_FULFILLMENT_HEADING_ID } from "./order-items-card";

/**
 * The order page's "Ship it yourself" card (wave 3b-1b): offers the "Mark as shipped" dialog for the
 * order's fulfillment while it is still at one of the seven statuses before a carrier label exists. It
 * reads the fulfillment itself (a Suspense child of the page, like the carrier card) and renders NOTHING
 * when there is none, when it is past those statuses (a carrier owns it, or it already shipped), or when
 * the read fails — the order page never breaks on it. The page only mounts it for staff who may ship.
 *
 * After a recorded hand-off the page re-reads and this card goes away; the dialog moves focus to the
 * fulfillment card's heading, which stays.
 */
export async function OrderMarkShippedCard({
  orderId,
  t,
}: {
  readonly orderId: string;
  readonly t: Dictionary;
}) {
  const result = await fetchFulfillmentByOrder(orderId);
  if (result.outcome !== "ok" || !canMarkShippedFrom(result.fulfillment.status)) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t.fulfillmentLifecycle.orderCardTitle}</CardTitle>
        <p className="text-muted-foreground text-sm">
          {t.fulfillmentLifecycle.markShippedOrderHint}
        </p>
      </CardHeader>
      <CardContent>
        <MarkShippedDialog
          orderId={orderId}
          fulfillmentOrderId={result.fulfillment.id}
          focusAfterSuccessId={ORDER_FULFILLMENT_HEADING_ID}
          t={t}
        />
      </CardContent>
    </Card>
  );
}
