import Link from "next/link";
import { Button, Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import type { OrderDetailDto } from "@/lib/api/orders";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import type { Dictionary } from "@/messages/en";
import { ProductThumb } from "@/components/products/product-thumb";
import { FulfillItemsButton } from "./fulfill-items-button";
import { OrderFulfillmentStatusBadge } from "./order-status-badge";

/**
 * The card's heading. It is always on the page, so after "Mark as shipped" is recorded (and the control that
 * opened the dialog is dropped by the re-read) focus can rest here instead of falling to the body.
 */
export const ORDER_FULFILLMENT_HEADING_ID = "order-fulfillment-heading";

/** An order in one of these states is over: nothing is left to fulfill, so no "Fulfill items". */
const NOTHING_TO_FULFILL: ReadonlySet<string> = new Set(["cancelled", "closed", "refunded"]);

/**
 * What the shopper chose for delivery. An order placed from Plan 3C on recorded the rate's NAME ("Express
 * 1-2 days"), shown as is; an older one recorded only a method key, which has a label of its own
 * ("Standard shipping") or shows as it was recorded.
 */
function deliveryMethodLine(
  method: string | null,
  recordedName: string | null | undefined,
  t: Dictionary,
): string {
  if (recordedName !== null && recordedName !== undefined && recordedName !== "") {
    return t.orderPage.deliveryMethodLine.replace("{method}", recordedName);
  }
  if (method === null) return t.orderPage.noDeliveryMethod;
  const name = (t.shippingMethodLabel as Record<string, string>)[method] ?? method;
  return t.orderPage.deliveryMethodLine.replace("{method}", name);
}

/**
 * The fulfillment card, like Shopify's: titled with the fulfillment status and the number of items
 * ("Unfulfilled (3)"), the delivery method, then one row per item — the product picture (a placeholder tile when
 * there is none), the title linking to the product, the variant and SKU, and
 * "price × quantity" with the line total. The footer is a "Fulfill items" button while nothing has been
 * opened (and the order is still live), or a "View fulfillment" link once a fulfillment exists.
 *
 * Fulfillment never waits for payment: a cash-on-delivery order can be fulfilled while its payment is
 * still pending — opening a fulfillment asks nothing of the order's payment status.
 */
export function OrderItemsCard({
  order,
  t,
  locale,
}: {
  readonly order: OrderDetailDto;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const itemCount = order.items.reduce((sum, item) => sum + item.quantity, 0);
  // Wave 3b-1a (R12): a fully refunded order keeps its lifecycle status now (the refund no longer makes it
  // terminal), so the payment status closes the gap; a partial refund still has items to fulfil.
  const canFulfill =
    order.fulfillmentStatus === "unfulfilled" &&
    !NOTHING_TO_FULFILL.has(order.status) &&
    order.paymentStatus !== "refunded";
  const hasFulfillment = order.fulfillmentStatus !== "unfulfilled";

  return (
    <Card>
      <CardHeader>
        <CardTitle
          id={ORDER_FULFILLMENT_HEADING_ID}
          tabIndex={-1}
          className="flex items-center gap-2 outline-none"
        >
          <OrderFulfillmentStatusBadge status={order.fulfillmentStatus} count={itemCount} t={t} />
        </CardTitle>
        <p className="text-muted-foreground text-sm">
          {deliveryMethodLine(order.shippingMethod, order.totals?.shippingName, t)}
        </p>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <ul className="divide-border flex flex-col divide-y">
          {order.items.map((item) => (
            <li key={item.id} className="flex items-start gap-3 py-3 first:pt-0">
              <ProductThumb url={item.imageUrl} alt={item.name} />
              <div className="min-w-0 flex-1">
                <Link
                  href={`/products/${item.productId}`}
                  className="hover:text-primary font-medium"
                >
                  {item.name}
                </Link>
                {item.variantTitle !== null && (
                  <p className="text-muted-foreground text-sm">{item.variantTitle}</p>
                )}
                {item.sku !== null && item.sku !== "" && (
                  <p className="text-muted-foreground text-sm">
                    {t.orderPage.sku.replace("{sku}", item.sku)}
                  </p>
                )}
              </div>
              <p className="text-muted-foreground text-sm tabular-nums">
                {t.orderPage.unitTimesQuantity
                  .replace("{price}", formatCurrency(locale, item.unitPriceMinor, order.currency))
                  .replace("{quantity}", String(item.quantity))}
              </p>
              <p className="w-24 text-end font-medium tabular-nums">
                {formatCurrency(locale, item.lineTotalMinor, order.currency)}
              </p>
            </li>
          ))}
        </ul>

        {canFulfill && (
          <FulfillItemsButton
            orderId={order.id}
            mode="unsupported"
            lines={order.items.map((item) => ({
              orderItemRef: item.id,
              productRef: item.productId,
              variantRef: item.variantRef,
              quantity: item.quantity,
            }))}
            t={t}
          />
        )}
        {hasFulfillment && (
          <Button variant="outline" asChild className="self-start">
            <Link href={`/orders/${order.id}/fulfillment`}>{t.orderPage.viewFulfillment}</Link>
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
