import Link from "next/link";
import { Button, Card, CardContent, CardHeader, CardTitle } from "@platform/ui";
import type {
  OrderDetailDto,
  OrderDetailItemDto,
  OrderFulfilmentFactsDto,
  OrderFulfilmentLineDto,
} from "@/lib/api/orders";
import { remainingLinesOf } from "@/lib/fulfillment/remaining-request";
import { formatCurrency } from "@/lib/format";
import type { Locale } from "@/lib/i18n";
import { partialMode } from "@/lib/orders/partial-mode";
import type { Dictionary } from "@/messages/en";
import { ProductThumb } from "@/components/products/product-thumb";
import { FulfillItemsButton } from "./fulfill-items-button";
import { FulfillItemsForm } from "./fulfill-items-form";
import { ORDER_FULFILLMENT_HEADING_ID } from "./order-fulfillment-heading";
import { OrderFulfillmentStatusBadge } from "./order-status-badge";

export { ORDER_FULFILLMENT_HEADING_ID } from "./order-fulfillment-heading";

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

/** The product picture, title (linking to the product), variant and SKU — shared by every row of this card. */
function ItemIdentity({ item, t }: { readonly item: OrderDetailItemDto; readonly t: Dictionary }) {
  return (
    <>
      <ProductThumb url={item.imageUrl} alt={item.name} />
      <div className="min-w-0 flex-1">
        <Link href={`/products/${item.productId}`} className="hover:text-primary font-medium">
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
    </>
  );
}

const refundedOf = (item: OrderDetailItemDto) => item.refundedQuantity ?? 0;
const refundPendingOf = (item: OrderDetailItemDto) => item.refundPendingQuantity ?? 0;

/**
 * "2 refunded" under the ordered quantity. Only an edit of an unpaid order changes that quantity, and such an order has
 * no refunds.
 */
function RefundedUnits({ item, t }: { readonly item: OrderDetailItemDto; readonly t: Dictionary }) {
  const [done, held] = [refundedOf(item), refundPendingOf(item)];
  return (
    <>
      {done > 0 && (
        <span className="text-foreground block">
          {t.orderPage.unitsRefunded.replace("{count}", String(done))}
        </span>
      )}
      {held > 0 && (
        <span className="text-foreground block">
          {t.orderPage.unitsRefundPending.replace("{count}", String(held))}
        </span>
      )}
    </>
  );
}

/** The full-order lines, each with "price × quantity" and its full-line total. */
function FullOrderLines({
  order,
  t,
  locale,
}: {
  readonly order: OrderDetailDto;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  return (
    <ul className="divide-border flex flex-col divide-y">
      {order.items.map((item) => (
        <li key={item.id} className="flex items-start gap-3 py-3 first:pt-0">
          <ItemIdentity item={item} t={t} />
          <p className="text-muted-foreground text-sm tabular-nums">
            {t.orderPage.unitTimesQuantity
              .replace("{price}", formatCurrency(locale, item.unitPriceMinor, order.currency))
              .replace("{quantity}", String(item.quantity))}
            <RefundedUnits item={item} t={t} />
          </p>
          <p className="w-24 text-end font-medium tabular-nums">
            {formatCurrency(locale, item.lineTotalMinor, order.currency)}
          </p>
        </li>
      ))}
    </ul>
  );
}

/**
 * The fulfillment card, like Shopify's: titled with the fulfillment status and the number of items
 * ("Unfulfilled (3)"), the delivery method, then one row per item — the product picture (a placeholder tile when
 * there is none), the title linking to the product, the variant and SKU, and "price × quantity" with the line
 * total. The footer is a "Fulfill items" button while nothing has been opened (and the order is still live), or a
 * "View fulfillment" link once a fulfillment exists.
 *
 * Wave 3b-1b-2 makes it mode-aware (`partialMode`, decided only from what the server sent):
 * - `unsupported` (an older API): EXACTLY the card above, plus a muted note that partial fulfilment isn't
 *   available on this server yet. No steppers, no per-fulfilment cards, no new write path.
 * - `whole-order-only` / `partial`: every number comes from the server's facts (`order.fulfillment`) — the
 *   remaining quantity per line, the unfulfilled total, the "not shipped yet" total — and is never derived here
 *   from the status enum, the newest fulfilment or the ordered quantity. The rows show the QUANTITY only: never
 *   "price × remaining" beside a full-line total. Full-line money lives in the collapsed "Ordered items" section.
 *
 * Fulfillment never waits for payment: a cash-on-delivery order can be fulfilled while its payment is
 * still pending — opening a fulfillment asks nothing of the order's payment status.
 *
 * `canFulfill` is the SERVER-derived `fulfillment:create` permission (a viewer sees no creation control). The two
 * creation owners (the quantity form, the whole-order button) are ALWAYS rendered in a fixed slot and told whether
 * a NEW request may start (`eligible`): creating a fulfilment revalidates this very page, so the re-read facts must
 * never unmount an owner that still holds the request's result (the navigation to the created id, a refusal and
 * the draft) — eligibility gates starting, not receiving.
 */
export function OrderItemsCard({
  order,
  t,
  locale,
  canFulfill,
}: {
  readonly order: OrderDetailDto;
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly canFulfill: boolean;
}) {
  const facts = order.fulfillment;
  if (partialMode(order) === "unsupported" || facts === undefined) {
    return <LegacyItemsCard order={order} t={t} locale={locale} mayFulfill={canFulfill} />;
  }
  return (
    <FactsItemsCard
      order={order}
      facts={facts}
      mode={order.supportsPartialFulfillment === true ? "partial" : "whole-order-only"}
      mayFulfill={canFulfill}
      t={t}
      locale={locale}
    />
  );
}

/** Today's card, unchanged (an older API), with the "partial fulfilment isn't available yet" note. */
function LegacyItemsCard({
  order,
  t,
  locale,
  mayFulfill,
}: {
  readonly order: OrderDetailDto;
  readonly t: Dictionary;
  readonly locale: Locale;
  readonly mayFulfill: boolean;
}) {
  const itemCount = order.items.reduce((sum, item) => sum + item.quantity, 0);
  // Wave 3b-1a (R12): a fully refunded order keeps its lifecycle status now (the refund no longer makes it
  // terminal), so the payment status closes the gap; a partial refund still has items to fulfil.
  const fulfillable =
    mayFulfill &&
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
        <FullOrderLines order={order} t={t} locale={locale} />

        {/* Always in this slot: a created fulfilment turns the status, and the re-read must not unmount the
            owner of the request that is navigating to it. */}
        <FulfillItemsButton
          key={order.id}
          orderId={order.id}
          mode="unsupported"
          eligible={fulfillable}
          lines={order.items.map((item) => ({
            orderItemRef: item.id,
            productRef: item.productId,
            variantRef: item.variantRef,
            quantity: item.quantity,
          }))}
          t={t}
        />
        {hasFulfillment && (
          <Button variant="outline" asChild className="self-start">
            <Link href={`/orders/${order.id}/fulfillment`}>{t.orderPage.viewFulfillment}</Link>
          </Button>
        )}
        <p role="note" className="text-muted-foreground text-sm">
          {t.orderPage.partialUnavailable}
        </p>
      </CardContent>
    </Card>
  );
}

/** The localized sentence for a data warning code; an unknown code gets the generic one. A lookup that never reads the prototype. */
function warningText(code: string, t: Dictionary): string {
  const warnings: Readonly<Record<string, string>> = t.fulfillmentCard.warnings;
  return Object.hasOwn(warnings, code)
    ? (warnings[code] ?? warnings["generic"] ?? "")
    : (warnings["generic"] ?? "");
}

function FactsItemsCard({
  order,
  facts,
  mode,
  mayFulfill,
  t,
  locale,
}: {
  readonly order: OrderDetailDto;
  readonly facts: OrderFulfilmentFactsDto;
  readonly mode: "whole-order-only" | "partial";
  readonly mayFulfill: boolean;
  readonly t: Dictionary;
  readonly locale: Locale;
}) {
  const itemsById = new Map(order.items.map((item) => [item.id, item]));
  const remainingLines = remainingLinesOf(facts);
  // A line the server cannot count (unknown legacy data, an anomaly) is shown as "needs review", never as a number.
  const reviewLines = facts.lines.filter((line) => line.state !== "exact");
  const remainingTotal = facts.exact ? facts.totals.remainingToAllocate : null;
  const unshipped = facts.totals.allocatedUnshippedUnits;
  const canFulfill = !NOTHING_TO_FULFILL.has(order.status) && order.paymentStatus !== "refunded";
  const mayStart = mayFulfill && canFulfill && facts.canCreate.allowed;
  const reason = facts.canCreate.reason;
  const warningCodes = [...new Set(facts.warnings.map((warning) => warning.code))];

  const rowFor = (line: OrderFulfilmentLineDto, children: React.ReactNode) => {
    const item = itemsById.get(line.orderItemRef);
    if (item === undefined) return null;
    return (
      <li key={line.orderItemRef} className="flex items-start gap-3 py-3 first:pt-0">
        <ItemIdentity item={item} t={t} />
        {children}
      </li>
    );
  };

  const wholeRemaining = remainingLines.flatMap((line) => {
    const item = itemsById.get(line.orderItemRef);
    return item === undefined || line.remainingToAllocate === null
      ? []
      : [
          {
            orderItemRef: line.orderItemRef,
            productRef: item.productId,
            variantRef: item.variantRef,
            quantity: line.remainingToAllocate,
          },
        ];
  });

  return (
    <Card>
      <CardHeader>
        <CardTitle
          id={ORDER_FULFILLMENT_HEADING_ID}
          tabIndex={-1}
          className="flex items-center gap-2 outline-none"
        >
          <OrderFulfillmentStatusBadge
            status={facts.status}
            {...(remainingTotal !== null && remainingTotal > 0 ? { count: remainingTotal } : {})}
            t={t}
          />
        </CardTitle>
        <p className="text-muted-foreground text-sm">
          {deliveryMethodLine(order.shippingMethod, order.totals?.shippingName, t)}
        </p>
        {unshipped !== null && unshipped > 0 && (
          <p className="text-muted-foreground text-sm">
            {t.orderPage.existingWorkNote.replace("{count}", String(unshipped))}
          </p>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {(remainingLines.length > 0 || reviewLines.length > 0) && (
          <section
            aria-label={t.orderFulfillmentStatus.unfulfilled}
            className="flex flex-col gap-2"
          >
            <h3 className="text-sm font-medium">
              {remainingTotal !== null
                ? t.orderPage.unfulfilledTitle.replace("{count}", String(remainingTotal))
                : t.orderFulfillmentStatus.unfulfilled}
            </h3>
            <ul className="divide-border flex flex-col divide-y">
              {remainingLines.map((line) =>
                rowFor(
                  line,
                  <p className="text-sm font-medium tabular-nums">
                    {t.orderPage.remainingUnits.replace(
                      "{count}",
                      String(line.remainingToAllocate ?? 0),
                    )}
                  </p>,
                ),
              )}
              {reviewLines.map((line) =>
                rowFor(
                  line,
                  <p role="note" className="text-sm font-medium">
                    {t.orderPage.needsReview}
                  </p>,
                ),
              )}
            </ul>
          </section>
        )}

        {remainingLines.length === 0 && reviewLines.length === 0 && facts.exact && (
          <p className="text-muted-foreground text-sm">
            {/* a line whose every unit was refunded before it shipped is not in the facts at all */}
            {facts.lines.length === 0
              ? t.orderPage.nothingLeftToFulfill
              : t.orderPage.allFulfilledNote}
          </p>
        )}

        {(reviewLines.length > 0 || warningCodes.length > 0) && (
          <section aria-label={t.orderPage.warningsTitle} className="flex flex-col gap-1">
            <p role="note" className="text-sm">
              {t.orderPage.needsReviewNote}
            </p>
            <ul className="text-muted-foreground list-disc ps-5 text-sm">
              {warningCodes.map((code) => (
                <li key={code}>{warningText(code, t)}</li>
              ))}
            </ul>
          </section>
        )}

        {/* The two creation owners sit in fixed slots whatever the latest facts say: they render nothing until
            one is engaged, and an engaged one outlives the refresh its own request caused (see the doc above). */}
        <FulfillItemsForm
          key={`form-${order.id}`}
          orderId={order.id}
          eligible={mayStart && mode === "partial"}
          lines={remainingLines.flatMap((line) => {
            const item = itemsById.get(line.orderItemRef);
            return item === undefined || line.remainingToAllocate === null
              ? []
              : [
                  {
                    orderItemRef: line.orderItemRef,
                    productRef: item.productId,
                    variantRef: item.variantRef,
                    name: item.name,
                    variantTitle: item.variantTitle,
                    remaining: line.remainingToAllocate,
                  },
                ];
          })}
          t={t}
        />
        <FulfillItemsButton
          key={`button-${order.id}`}
          orderId={order.id}
          mode="whole-order-only"
          eligible={mayStart && mode === "whole-order-only"}
          lines={wholeRemaining}
          t={t}
        />
        {mayFulfill &&
          canFulfill &&
          !facts.canCreate.allowed &&
          reason === "PARTIAL_FULFILLMENT_DISABLED" && (
            <p role="note" className="text-muted-foreground text-sm">
              {t.orderPage.partialDisabledNote}
            </p>
          )}
        {mayFulfill &&
          canFulfill &&
          !facts.canCreate.allowed &&
          reason === "LEGACY_FULFILMENT_AMBIGUOUS" && (
            <p role="note" className="text-muted-foreground text-sm">
              {t.orderPage.legacyBlockedNote}
            </p>
          )}

        <details
          className="group"
          // what is left above is less than what was ordered: say why without a click
          open={order.items.some((item) => refundedOf(item) + refundPendingOf(item) > 0)}
        >
          <summary className="text-muted-foreground hover:text-foreground cursor-pointer text-sm font-medium">
            {t.orderPage.orderedItems}
          </summary>
          <div className="mt-3">
            <FullOrderLines order={order} t={t} locale={locale} />
          </div>
        </details>
      </CardContent>
    </Card>
  );
}
