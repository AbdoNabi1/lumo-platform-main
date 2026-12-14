import { fetchFulfillmentsByOrder } from "@/lib/api/fulfillment";
import type { Locale } from "@/lib/i18n";
import type { Dictionary } from "@/messages/en";
import type { NamedOrderLine } from "@/lib/fulfillment/item-label";
import { OrderFulfilmentCards, type FulfilmentListState } from "./order-fulfilment-cards";

/**
 * The order page's fulfilment cards (wave 3b-1b-2): reads the collection (`fulfillment:read`; a Suspense child
 * of the page) and hands it to the client cards. A 403 and any other failed read are their OWN states — never
 * an empty list — and the client keeps the owner of an open "Mark as shipped" dialog alive across them.
 */
export async function OrderFulfilmentSection({
  orderId,
  lines,
  canShip,
  orderAllowsShipping,
  t,
  locale,
}: {
  readonly orderId: string;
  readonly lines: readonly NamedOrderLine[];
  readonly canShip: boolean;
  readonly orderAllowsShipping: boolean;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const result = await fetchFulfillmentsByOrder(orderId);
  const list: FulfilmentListState =
    result.outcome === "ok"
      ? { kind: "ok", fulfillments: result.fulfillments }
      : result.outcome === "unauthorized" && result.status === 403
        ? { kind: "forbidden" }
        : { kind: "unavailable" };
  return (
    <OrderFulfilmentCards
      orderId={orderId}
      list={list}
      lines={lines}
      canShip={canShip}
      orderAllowsShipping={orderAllowsShipping}
      t={t}
      locale={locale}
    />
  );
}
