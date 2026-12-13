import { fetchFulfillmentByOrder } from "@/lib/api/fulfillment";
import { canMarkShippedFrom } from "@/lib/fulfillment-lifecycle";
import type { Dictionary } from "@/messages/en";
import { ORDER_FULFILLMENT_HEADING_ID } from "./order-items-card";
import { OrderMarkShippedOwner } from "./order-mark-shipped-owner";

/**
 * The order page's "Ship it yourself" card (wave 3b-1b): reads the order's fulfillment (a Suspense child
 * of the page, like the carrier card) and decides, on the server, whether a NEW "Mark as shipped" may
 * start: the order is not over or fully refunded (`orderAllowsShipping`), the fulfillment is readable and
 * still at one of the seven statuses before a carrier label exists. The page mounts it for every staff
 * member who may ship and it ALWAYS renders the client owner: the page re-reads after every mark-shipped
 * outcome, and a refusal or success that makes the order or fulfillment ineligible must not take the
 * dialog (request, draft, refusal, success focus) away. Ineligible and idle, the owner renders nothing,
 * so the order page never breaks on a failed read.
 *
 * After a recorded hand-off the dialog moves focus to the fulfillment card's heading, which stays.
 */
export async function OrderMarkShippedCard({
  orderId,
  orderAllowsShipping,
  t,
}: {
  readonly orderId: string;
  /** The order itself is not cancelled, closed or fully refunded (read by the page). */
  readonly orderAllowsShipping: boolean;
  readonly t: Dictionary;
}) {
  const result = await fetchFulfillmentByOrder(orderId);
  const fulfillment = result.outcome === "ok" ? result.fulfillment : null;

  return (
    <OrderMarkShippedOwner
      orderId={orderId}
      fulfillmentOrderId={fulfillment?.id ?? null}
      eligible={
        orderAllowsShipping && fulfillment !== null && canMarkShippedFrom(fulfillment.status)
      }
      focusAfterSuccessId={ORDER_FULFILLMENT_HEADING_ID}
      t={t}
    />
  );
}
