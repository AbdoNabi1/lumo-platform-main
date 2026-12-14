import { afterEach, describe, expect, it } from "vitest";
import { parseShipmentItems } from "@platform/notifications";
import type { Order } from "@platform/orders";
import {
  FulfillmentNotificationAdapter,
  shipmentItemsJson,
} from "./fulfillment-notification.adapter";
import {
  fakeNotifier,
  fakeOrder,
  ordersReturning,
  spyLogger,
} from "./testing/notification-test-support";

const detail = { fulfillmentOrderId: "ff-1", trackingNumber: "5108002", carrier: "bosta" };

/** Wave 2b: the shipping confirmation, once per shipment. */
describe("FulfillmentNotificationAdapter", () => {
  let log: ReturnType<typeof spyLogger> | undefined;
  afterEach(() => log?.restore());

  it("tracking assigned: one shipping_confirmation with tracking number and carrier", async () => {
    expect.hasAssertions();
    const { notifier, requests } = fakeNotifier();
    const adapter = new FulfillmentNotificationAdapter(notifier, ordersReturning(fakeOrder()));
    await adapter.notify("order-7", "tracking_assigned", "t1", detail);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      tenantId: "t1",
      template: "shipping_confirmation",
      eventKey: "ff-1:5108002",
      recipientRef: "cust-1",
      variables: {
        order_number: "#1042",
        tracking_number: "5108002",
        carrier: "bosta",
        customer_ref: "cust-1",
      },
    });
  });

  it("manual hand-off: the merchant's own carrier, number and link, nothing synthesized", async () => {
    expect.hasAssertions();
    const { notifier, requests } = fakeNotifier();
    const adapter = new FulfillmentNotificationAdapter(notifier, ordersReturning(fakeOrder()));
    await adapter.notify("order-7", "shipment_dispatched", "t1", {
      fulfillmentOrderId: "ff-2",
      trackingNumber: "TRK-9",
      carrier: "Local Courier",
      trackingUrl: "https://track.example/TRK-9",
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      eventKey: "ff-2:TRK-9",
      variables: {
        tracking_number: "TRK-9",
        carrier: "Local Courier",
        tracking_url: "https://track.example/TRK-9",
      },
    });
  });

  it("manual hand-off with no tracking: key <id>:shipped and no tracking variables at all", async () => {
    expect.hasAssertions();
    const { notifier, requests } = fakeNotifier();
    const adapter = new FulfillmentNotificationAdapter(notifier, ordersReturning(fakeOrder()));
    await adapter.notify("order-7", "shipment_dispatched", "t1", { fulfillmentOrderId: "ff-3" });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.eventKey).toBe("ff-3:shipped");
    expect(Object.keys(requests[0]?.variables ?? {}).sort()).toEqual([
      "customer_ref",
      "order_number",
    ]);
  });

  it("tracking_assigned and shipment_dispatched share one key, so the second is deduplicated downstream", async () => {
    expect.hasAssertions();
    const { notifier, requests } = fakeNotifier();
    const adapter = new FulfillmentNotificationAdapter(notifier, ordersReturning(fakeOrder()));
    await adapter.notify("order-7", "tracking_assigned", "t1", detail);
    await adapter.notify("order-7", "shipment_dispatched", "t1", detail);
    expect(new Set(requests.map((r) => `${r.template}:${r.eventKey}`)).size).toBe(1);
    // A re-labelled shipment is a new shipment.
    await adapter.notify("order-7", "tracking_assigned", "t1", {
      ...detail,
      trackingNumber: "999",
    });
    expect(requests.at(-1)?.eventKey).toBe("ff-1:999");
  });

  it("says nothing for any other fulfilment status, or without detail", async () => {
    expect.hasAssertions();
    const { notifier, requests } = fakeNotifier();
    const adapter = new FulfillmentNotificationAdapter(notifier, ordersReturning(fakeOrder()));
    for (const status of [
      "created",
      "reservation_requested",
      "confirmed",
      "picking_started",
      "packing_completed",
      "shipment_created",
      "in_transit",
      "out_for_delivery",
      "delivered",
      "cancelled",
    ]) {
      await adapter.notify("order-7", status, "t1", detail);
    }
    await adapter.notify("order-7", "tracking_assigned", "t1");
    expect(requests).toEqual([]);
  });

  it("sends nothing and never throws when the order is missing or the notifier fails", async () => {
    expect.hasAssertions();
    log = spyLogger();
    const missing = fakeNotifier();
    await new FulfillmentNotificationAdapter(missing.notifier, ordersReturning(null)).notify(
      "order-7",
      "tracking_assigned",
      "t1",
      detail,
    );
    expect(missing.requests).toEqual([]);
    const failing = fakeNotifier({ throws: true });
    await expect(
      new FulfillmentNotificationAdapter(failing.notifier, ordersReturning(fakeOrder())).notify(
        "order-7",
        "tracking_assigned",
        "t1",
        detail,
      ),
    ).resolves.toBeUndefined();
    expect(log.dumped()).not.toContain("a@b.test");
  });
});

/** An order with two lines of one product (variants), one of another, named from their immutable snapshots. */
function orderWithLines() {
  const line = (
    id: string,
    productId: string,
    name: string,
    variantRef?: string,
    title?: string,
  ) => ({
    id: { toString: () => id },
    quantity: 5,
    snapshot: {
      productId,
      name,
      ...(variantRef === undefined ? {} : { variantRef }),
      ...(title === undefined ? {} : { variantTitle: title }),
      unitPrice: { amountMinor: 1000 },
    },
  });
  return {
    ...fakeOrder(),
    items: [
      line("oi-1", "p-wagon", "Wagon", "v-red", "Red"),
      line("oi-2", "p-wagon", "Wagon", "v-blue", "Blue"),
      line("oi-3", "p-scarf", "Scarf"),
    ],
  } as unknown as ReturnType<typeof fakeOrder>;
}
const parsedItems = (variables: Readonly<Record<string, string>> | undefined) =>
  parseShipmentItems(variables?.["shipment_items_json"]);

/** Wave 3b-1b-2 (C4 §3): the mail carries THIS shipment's items; the dedup key is unchanged. */
describe("FulfillmentNotificationAdapter — shipment items", () => {
  it("two manual partial dispatches are two mails: distinct keys, each with its OWN items", async () => {
    expect.hasAssertions();
    const { notifier, requests } = fakeNotifier();
    const adapter = new FulfillmentNotificationAdapter(notifier, ordersReturning(orderWithLines()));

    await adapter.notify("order-7", "shipment_dispatched", "t1", {
      fulfillmentOrderId: "ff-1",
      items: [{ productRef: "p-wagon", quantity: 2, orderItemRef: "oi-1", variantRef: "v-red" }],
    });
    await adapter.notify("order-7", "shipment_dispatched", "t1", {
      fulfillmentOrderId: "ff-2",
      items: [
        { productRef: "p-wagon", quantity: 3, orderItemRef: "oi-1", variantRef: "v-red" },
        { productRef: "p-scarf", quantity: 5, orderItemRef: "oi-3" },
      ],
    });

    expect(requests.map((r) => r.eventKey)).toEqual(["ff-1:shipped", "ff-2:shipped"]);
    expect(parsedItems(requests[0]?.variables)).toEqual({
      lines: [{ name: "Wagon", variantTitle: "Red", quantity: 2 }],
      more: 0,
    });
    expect(parsedItems(requests[1]?.variables)).toEqual({
      lines: [
        { name: "Wagon", variantTitle: "Red", quantity: 3 },
        { name: "Scarf", variantTitle: null, quantity: 5 },
      ],
      more: 0,
    });
  });

  it("a replay of either dispatch builds the SAME key and items, so the templated notifier dedups it", async () => {
    expect.hasAssertions();
    const { notifier, requests } = fakeNotifier();
    const adapter = new FulfillmentNotificationAdapter(notifier, ordersReturning(orderWithLines()));
    const detail = {
      fulfillmentOrderId: "ff-1",
      trackingNumber: "T-1",
      items: [{ productRef: "p-scarf", quantity: 5, orderItemRef: "oi-3" }],
    };

    await adapter.notify("order-7", "tracking_assigned", "t1", detail);
    await adapter.notify("order-7", "shipment_dispatched", "t1", detail);

    expect(new Set(requests.map((r) => r.eventKey))).toEqual(new Set(["ff-1:T-1"]));
    expect(requests[0]?.variables).toEqual(requests[1]?.variables);
  });

  it("a no-tracking dispatch keeps key <id>:shipped and sends the items block without tracking variables", async () => {
    expect.hasAssertions();
    const { notifier, requests } = fakeNotifier();
    const adapter = new FulfillmentNotificationAdapter(notifier, ordersReturning(orderWithLines()));

    await adapter.notify("order-7", "shipment_dispatched", "t1", {
      fulfillmentOrderId: "ff-3",
      items: [{ productRef: "p-scarf", quantity: 1, orderItemRef: "oi-3" }],
    });

    expect(requests[0]?.eventKey).toBe("ff-3:shipped");
    expect(Object.keys(requests[0]?.variables ?? {}).sort()).toEqual([
      "customer_ref",
      "order_number",
      "shipment_items_json",
    ]);
  });

  it("an older caller (no items in the detail) sends no shipment_items_json at all", async () => {
    expect.hasAssertions();
    const { notifier, requests } = fakeNotifier();
    const adapter = new FulfillmentNotificationAdapter(notifier, ordersReturning(orderWithLines()));

    await adapter.notify("order-7", "shipment_dispatched", "t1", { fulfillmentOrderId: "ff-4" });

    expect(requests[0]?.variables).not.toHaveProperty("shipment_items_json");
  });

  it("resolves by the order line ref; a ref-less item only when exactly one line matches, else it is counted, never guessed", () => {
    expect.hasAssertions();
    const order = orderWithLines() as unknown as Order;

    const parsed = parseShipmentItems(
      shipmentItemsJson(order, [
        // by ref: the Blue line, even though the product has two lines
        { productRef: "p-wagon", quantity: 1, orderItemRef: "oi-2" },
        // ref-less, one line of the product: named
        { productRef: "p-scarf", quantity: 2 },
        // ref-less, two lines of the product: ambiguous -> omitted, counted
        { productRef: "p-wagon", quantity: 3 },
        // ref-less with a variant: unique -> named
        { productRef: "p-wagon", quantity: 4, variantRef: "v-red" },
        // the ref names a line of ANOTHER product: not trusted
        { productRef: "p-scarf", quantity: 1, orderItemRef: "oi-1" },
        // unknown product / unknown ref: never printed under the raw product id
        { productRef: "p-gone", quantity: 1 },
        { productRef: "p-wagon", quantity: 1, orderItemRef: "oi-missing" },
      ]),
    );

    expect(parsed).toEqual({
      lines: [
        { name: "Wagon", variantTitle: "Blue", quantity: 1 },
        { name: "Scarf", variantTitle: null, quantity: 2 },
        { name: "Wagon", variantTitle: "Red", quantity: 4 },
      ],
      more: 4,
    });
    expect(JSON.stringify(parsed)).not.toMatch(/p-gone|p-wagon|oi-/);
  });

  it("is EXACTLY JSON.stringify({lines:[{name,variantTitle,quantity}],more}) and caps names and the list", () => {
    expect.hasAssertions();
    const order = orderWithLines() as unknown as Order;
    expect(
      shipmentItemsJson(order, [{ productRef: "p-scarf", quantity: 2, orderItemRef: "oi-3" }]),
    ).toBe('{"lines":[{"name":"Scarf","variantTitle":null,"quantity":2}],"more":0}');

    const many = Array.from({ length: 53 }, () => ({
      productRef: "p-scarf",
      quantity: 1,
      orderItemRef: "oi-3",
    }));
    const capped = JSON.parse(shipmentItemsJson(order, many)) as { lines: unknown[]; more: number };
    expect(capped.lines).toHaveLength(50);
    expect(capped.more).toBe(3);
  });

  it("an unreadable order sends nothing (and never throws), exactly like before", async () => {
    expect.hasAssertions();
    const { notifier, requests } = fakeNotifier();
    await new FulfillmentNotificationAdapter(notifier, ordersReturning(null)).notify(
      "order-7",
      "shipment_dispatched",
      "t1",
      {
        fulfillmentOrderId: "ff-1",
        items: [{ productRef: "p-scarf", quantity: 1 }],
      },
    );
    expect(requests).toEqual([]);
  });
});
