import type {
  FulfillmentNotificationDetail,
  FulfillmentNotificationPort,
} from "@platform/fulfillment";
import type { Order, OrderController } from "@platform/orders";
import { guardedTrigger, type MailNotifier } from "./notification-trigger";

/** At most this many items / characters per name travel in one mail's variables; the rest is counted in `more`. */
const SHIPMENT_ITEMS_MAX_LINES = 50;
const SHIPMENT_ITEM_NAME_MAX = 200;

type ShipmentItems = NonNullable<FulfillmentNotificationDetail["items"]>;

/**
 * The stored variable `shipment_items_json`: EXACTLY `JSON.stringify({ lines: [{ name, variantTitle,
 * quantity }], more })` — the one shape the notifications parser (`parseShipmentItems`), the Settings preview
 * and the renderer share. Each item is named from the ORDER's immutable snapshot: by its `orderItemRef`
 * (the order item's id; the snapshot's product must agree), else by product (+ variant) ONLY when exactly one
 * order line matches. An item that cannot be named is NEVER printed under a guess or a raw product id: it
 * is left out and counted in `more`. Quantities are the fulfilment's own, never the order's.
 */
export function shipmentItemsJson(order: Order, items: ShipmentItems): string {
  const lines: { name: string; variantTitle: string | null; quantity: number }[] = [];
  let more = 0;
  for (const item of items) {
    const named = nameOf(order, item);
    if (named === undefined || lines.length >= SHIPMENT_ITEMS_MAX_LINES) {
      more += 1;
      continue;
    }
    lines.push({ ...named, quantity: item.quantity });
  }
  return JSON.stringify({ lines, more });
}

function nameOf(
  order: Order,
  item: ShipmentItems[number],
): { name: string; variantTitle: string | null } | undefined {
  const matches =
    item.orderItemRef !== undefined
      ? order.items.filter(
          (line) =>
            line.id.toString() === item.orderItemRef && line.snapshot.productId === item.productRef,
        )
      : order.items.filter(
          (line) =>
            line.snapshot.productId === item.productRef &&
            (item.variantRef === undefined || line.snapshot.variantRef === item.variantRef),
        );
  const [only] = matches;
  if (matches.length !== 1 || only === undefined) return undefined;
  const name = only.snapshot.name.trim();
  if (name === "") return undefined;
  return {
    name: name.slice(0, SHIPMENT_ITEM_NAME_MAX),
    variantTitle: only.snapshot.variantTitle?.slice(0, SHIPMENT_ITEM_NAME_MAX) ?? null,
  };
}

/** The fulfilment statuses at which a parcel has a tracking number and counts as shipped. */
const SHIPPED_STATUSES: ReadonlySet<string> = new Set(["tracking_assigned", "shipment_dispatched"]);

/**
 * Wave 2b: Fulfillment's `NotificationPort` over the templated notifier: the customer's "your order is
 * on its way" mail (`shipping_confirmation`), with the tracking number when there is one.
 *
 * ONE mail per shipment: a fulfillment passes `tracking_assigned` and then `shipment_dispatched` with
 * the same tracking number, and both reach here, so the idempotency key is
 * `<fulfillment order>:<tracking number>`. The first to arrive mails; the second finds the notification
 * and does nothing. Re-attaching a different label later (a new tracking number) is a new shipment and
 * mails again. Every other fulfilment status says nothing to the customer.
 *
 * Wave 3b-1b-2: the mail describes THIS shipment. `detail.items` (the fulfilment's own immutable items) become
 * `shipment_items_json`, named from the order's snapshot, so two manual partial dispatches are two mails with
 * their own items. The key is UNCHANGED (`<fulfilment>:<tracking | "shipped">`): two partials ⇒ two keys, a replay
 * ⇒ the same key ⇒ no second mail, and a Bosta label then dispatch of one fulfilment ⇒ one mail. Label or
 * tracking assignment is never turned into an order-wide completion event.
 *
 * Nothing is synthesized: `tracking_url` and `carrier` are passed only when the fulfilment carries them
 * (a manual hand-off's merchant-typed link and carrier name, or a carrier's own reference); the template's
 * `{{tracking_details}}` block then prints exactly the lines that exist. `orderRef` is the order id.
 */
export class FulfillmentNotificationAdapter implements FulfillmentNotificationPort {
  private readonly notifier: MailNotifier;
  private readonly orders: Pick<OrderController, "getOrder">;

  constructor(notifier: MailNotifier, orders: Pick<OrderController, "getOrder">) {
    this.notifier = notifier;
    this.orders = orders;
  }

  async notify(
    orderRef: string,
    status: string,
    tenantId: string,
    detail?: FulfillmentNotificationDetail,
  ): Promise<void> {
    if (!SHIPPED_STATUSES.has(status) || detail === undefined) return;
    await guardedTrigger("shipping_confirmation", { tenantId, orderRef }, async () => {
      const response = await this.orders.getOrder({ tenantId, orderId: orderRef });
      if (response.status !== 200) return { ok: false, error: { code: "ORDER_NOT_FOUND" } };
      const order = response.body as Order;
      return this.notifier.execute({
        tenantId,
        template: "shipping_confirmation",
        eventKey: `${detail.fulfillmentOrderId}:${detail.trackingNumber ?? "shipped"}`,
        sourceRef: `fulfillment:${order.orderNumber.value}`,
        recipientRef: order.customerRef,
        variables: {
          order_number: order.orderNumber.value,
          customer_ref: order.customerRef,
          ...(detail.trackingNumber === undefined
            ? {}
            : { tracking_number: detail.trackingNumber }),
          ...(detail.carrier === undefined ? {} : { carrier: detail.carrier }),
          ...(detail.trackingUrl === undefined ? {} : { tracking_url: detail.trackingUrl }),
          ...(detail.items === undefined
            ? {}
            : { shipment_items_json: shipmentItemsJson(order, detail.items) }),
        },
      });
    });
  }
}
