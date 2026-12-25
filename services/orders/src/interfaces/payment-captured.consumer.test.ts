import { describe, expect, it } from "vitest";
import type { Clock, IdGenerator } from "@platform/contracts";
import type { IntegrationEvent } from "@platform/domain-events";
import { InMemoryEventSerializer } from "@platform/domain-events/testing";
import { InMemoryOutboxStore, OutboxWriter, rootEventContext } from "@platform/messaging";
import { NotFoundError, type Logger } from "@platform/utils";
import { Money, UniqueEntityId } from "@platform/domain";
import { MarkOrderPaid } from "../application/mark-order-paid.use-case";
import { PlaceOrder } from "../application/place-order.use-case";
import { RecordCheckoutPayment } from "../application/record-checkout-payment.use-case";
import { Order } from "../domain/order";
import { OrderItem } from "../domain/order-item";
import { derivePaymentStatus, isOpenOrder } from "../domain/order-statuses";
import { AddressSnapshot } from "../domain/value-objects/address-snapshot";
import { OrderNumber } from "../domain/value-objects/order-number";
import { OrderTotalsSnapshot } from "../domain/value-objects/order-totals-snapshot";
import { ProductSnapshot } from "../domain/value-objects/product-snapshot";
import { InMemoryOrderNumberAllocator } from "../infrastructure/in-memory-order-number-allocator";
import { InMemoryOrderRepository } from "../infrastructure/in-memory-order-repository";
import { InMemoryUnitOfWork } from "../infrastructure/in-memory-unit-of-work";
import { OrderEventTranslator } from "../infrastructure/order-event-translator";
import { PaymentCapturedConsumer, type PaymentCapturedPayload } from "./payment-captured.consumer";

const clock: Clock = { now: () => new Date("2026-07-05T00:00:00.000Z") };

function sequentialIds(): IdGenerator {
  let n = 0;
  return { generate: () => `id-${(n += 1)}` };
}

function silentLogger(): Logger {
  const log: Logger = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
    child: () => log,
  };
  return log;
}

function wire() {
  const idGenerator = sequentialIds();
  const outboxStore = new InMemoryOutboxStore();
  const outbox = new OutboxWriter({
    store: outboxStore,
    translator: new OrderEventTranslator(),
    serializer: new InMemoryEventSerializer(),
    clock,
    producer: "orders",
  });
  const orders = new InMemoryOrderRepository({ outbox, context: rootEventContext(idGenerator) });
  const unitOfWork = new InMemoryUnitOfWork();
  const placeOrder = new PlaceOrder({
    orders,
    unitOfWork,
    idGenerator,
    clock,
    orderNumbers: new InMemoryOrderNumberAllocator(),
  });
  const markOrderPaid = new MarkOrderPaid({ orders, unitOfWork, idGenerator, clock });
  const recordCheckoutPayment = new RecordCheckoutPayment({
    orders,
    unitOfWork,
    idGenerator,
    clock,
  });
  const consumer = new PaymentCapturedConsumer({
    markOrderPaid,
    logger: silentLogger(),
  });
  return { placeOrder, consumer, orders, outbox: outboxStore, recordCheckoutPayment };
}

function capturedEvent(
  orderId: string,
  messageId = "msg-1",
): IntegrationEvent<PaymentCapturedPayload> {
  return {
    messageId,
    type: "payments.payment_intent.captured",
    eventVersion: 1,
    aggregateId: "intent-1",
    aggregateType: "payment_intent",
    occurredAt: "2026-07-05T00:00:00.000Z",
    correlationId: "corr-1",
    causationId: "cause-1",
    tenantId: "tenant-a",
    payload: { orderRef: orderId, amountMinor: 3998, currency: "USD" },
    metadata: {},
  };
}

async function placeAnOrder(placeOrder: PlaceOrder): Promise<string> {
  const placed = await placeOrder.execute({
    tenantId: "tenant-a",
    customerRef: "customer-1",
    currency: "USD",
    items: [{ productId: "p-1", name: "Toy Wagon", unitPriceAmountMinor: 1999, quantity: 2 }],
    shippingAddress: { line1: "1 Main St", city: "Town", postalCode: "12345", country: "US" },
  });
  if (!placed.ok) throw new Error("setup failed");
  return placed.value.orderId;
}

/** Builds and persists a checkout/saga order sitting at `payment_requested`, ready to be captured. */
async function orderAwaitingCapture(
  orders: InMemoryOrderRepository,
  orderId: string,
  /** Where the order stops: `created` is what checkout leaves behind; `payment_requested` is what a capture needs. */
  stopAt: "created" | "payment_requested" = "payment_requested",
): Promise<void> {
  const price = Money.create(1999, "USD");
  if (!price.ok) throw new Error("invalid fixture");
  const snapshot = ProductSnapshot.create("p-1", "Toy Wagon", price.value);
  if (!snapshot.ok) throw new Error("invalid fixture");
  const item = OrderItem.create(UniqueEntityId.from("item-1"), snapshot.value, 2);
  const addressResult = AddressSnapshot.create("1 Main St", "Town", "12345", "US");
  if (!addressResult.ok) throw new Error("invalid fixture");
  const orderNumberResult = OrderNumber.create("ORD-SAGA-1");
  if (!orderNumberResult.ok) throw new Error("invalid fixture");
  const totals = OrderTotalsSnapshot.create({
    subtotalMinor: 3998,
    taxMinor: 0,
    shippingMinor: 0,
    discountMinor: 0,
    totalMinor: 3998,
    currency: "USD",
  });
  const order = Order.createFromCheckout(
    UniqueEntityId.from(orderId),
    orderNumberResult.value,
    "customer-1",
    "USD",
    [item],
    addressResult.value,
    addressResult.value,
    totals,
    "checkout-1",
    "evt-create",
    new Date(0),
  );
  if (stopAt === "payment_requested") {
    order.confirm("evt-1", new Date(0));
    order.markAwaitingPayment("evt-2", new Date(0));
    order.requestPayment("payment-requested-ref", "evt-3", new Date(0));
  }
  await orders.save(order, "tenant-a");
}

describe("PaymentCapturedConsumer (first real cross-context flow)", () => {
  it("marks the order paid through the application layer", async () => {
    const { placeOrder, consumer, orders } = wire();
    const orderId = await placeAnOrder(placeOrder);

    await consumer.handle(capturedEvent(orderId));

    const order = await orders.findById(orderId, "tenant-a");
    expect(order?.status).toBe("paid");
  });

  it("treats a duplicate capture (order already paid) as idempotent success", async () => {
    const { placeOrder, consumer, orders } = wire();
    const orderId = await placeAnOrder(placeOrder);
    await consumer.handle(capturedEvent(orderId, "msg-1"));

    await expect(consumer.handle(capturedEvent(orderId, "msg-2"))).resolves.toBeUndefined();

    expect((await orders.findById(orderId, "tenant-a"))?.status).toBe("paid");
  });

  it("WP-11 (T11.6): a duplicate captured event produces one paid order and exactly one orders.order.paid event — the guard in markPaid throws before the second call ever raises a second one", async () => {
    const { placeOrder, consumer, orders, outbox } = wire();
    const orderId = await placeAnOrder(placeOrder);

    await consumer.handle(capturedEvent(orderId, "msg-1"));
    await consumer.handle(capturedEvent(orderId, "msg-2")); // redelivery of the same fact

    expect((await orders.findById(orderId, "tenant-a"))?.status).toBe("paid");
    const paidEntries = outbox.snapshot().filter((entry) => entry.topic === "orders.order.paid.v1");
    expect(paidEntries).toHaveLength(1);
  });

  it("throws NotFound for an unknown order (retryable cross-context race)", async () => {
    const { consumer } = wire();
    await expect(consumer.handle(capturedEvent("missing-order"))).rejects.toBeInstanceOf(
      NotFoundError,
    );
  });

  it("throws on a capture after refund (genuine anomaly → DLQ, never swallowed)", async () => {
    const { placeOrder, consumer, orders } = wire();
    const orderId = await placeAnOrder(placeOrder);
    await consumer.handle(capturedEvent(orderId, "msg-1"));
    const order = await orders.findById(orderId, "tenant-a");
    order?.refund({ canRefund: (status) => status === "paid" }, "evt-r", clock.now());
    if (order) await orders.save(order, "tenant-a");

    await expect(consumer.handle(capturedEvent(orderId, "msg-3"))).rejects.toThrow(/refunded/);
  });

  it("marks a checkout/saga order (payment_requested) paid through completePayment, reaching payment_received (Sprint A1)", async () => {
    const { consumer, orders } = wire();
    const orderId = "order-saga-1";
    await orderAwaitingCapture(orders, orderId);

    await consumer.handle(capturedEvent(orderId));

    const order = await orders.findById(orderId, "tenant-a");
    expect(order?.status).toBe("payment_received");
  });

  // Plan 3B (Task 3) closes G-121. Checkout leaves an order at `created`, and a capture — a card's
  // or a confirmed cash collection's, it is the same event — only pays an order that has reached
  // `payment_requested`. `RecordCheckoutPayment` (called when the payment is opened) is what takes
  // it there, so the capture that follows now pays it.
  it("pays a checkout order whose payment was recorded: created → payment_requested → payment_received (closes G-121)", async () => {
    const { consumer, orders, recordCheckoutPayment } = wire();
    const orderId = "order-saga-created";
    await orderAwaitingCapture(orders, orderId, "created");
    await recordCheckoutPayment.execute({ tenantId: "tenant-a", orderId, paymentRef: "intent-1" });

    await consumer.handle(capturedEvent(orderId));

    const paid = await orders.findById(orderId, "tenant-a");
    expect(paid?.status).toBe("payment_received");
    expect(paid?.paymentRef).toBe("intent-1");
  });

  // The consumer itself is unchanged: an order that was NEVER linked to a payment (e.g. the link was
  // refused, see `RecordCheckoutPayment`) is still not paid by a capture — it throws (retry, then
  // DLQ) rather than guess, and the order stays where it was.
  it("still refuses a capture for a checkout order that was never linked to a payment", async () => {
    const { consumer, orders } = wire();
    const orderId = "order-saga-unlinked";
    await orderAwaitingCapture(orders, orderId, "created");

    await expect(consumer.handle(capturedEvent(orderId))).rejects.toThrow(
      /cannot be paid from status "created"/,
    );

    expect((await orders.findById(orderId, "tenant-a"))?.status).toBe("created");
  });

  it("treats a duplicate capture for an already-payment_received checkout/saga order as idempotent success (Sprint A1)", async () => {
    const { consumer, orders } = wire();
    const orderId = "order-saga-2";
    await orderAwaitingCapture(orders, orderId);
    await consumer.handle(capturedEvent(orderId, "msg-1"));

    await expect(consumer.handle(capturedEvent(orderId, "msg-2"))).resolves.toBeUndefined();

    expect((await orders.findById(orderId, "tenant-a"))?.status).toBe("payment_received");
  });
});

describe("the customer paid after the order was cancelled (wave 3b-3b)", () => {
  const ORDER = "order-late";
  const read = async (orders: InMemoryOrderRepository) => {
    const order = await orders.findById(ORDER, "tenant-a");
    if (order === null) throw new Error("order lost");
    return order;
  };
  /** Cancelled at `at`; by default later than the clock that records the payment, as with two servers. */
  const cancelled = async (at = new Date("2026-07-05T00:00:00.500Z"), closed = false) => {
    const wired = wire();
    await orderAwaitingCapture(wired.orders, ORDER);
    const order = await read(wired.orders);
    order.cancel("evt-cancel", at);
    if (closed) order.close("evt-close", at);
    await wired.orders.save(order, "tenant-a");
    return { ...wired, sent: wired.outbox.snapshot().length };
  };

  it("keeps the order cancelled and says the money is here", async () => {
    const { consumer, orders } = await cancelled();

    await consumer.handle(capturedEvent(ORDER));

    const order = await read(orders);
    expect(order.status).toBe("cancelled");
    expect(isOpenOrder(order.history)).toBe(false);
    expect(derivePaymentStatus(order.history)).toBe("paid");
    expect(order.paymentRef).toBe("intent-1");
    expect(order.history.map((e) => e.type).slice(-3)).toEqual([
      "cancelled",
      "payment_received",
      "cancelled",
    ]);
  });

  it("dates the rows one after the other, whatever the clock says: storage sorts them by time", async () => {
    const { consumer, orders } = await cancelled();

    await consumer.handle(capturedEvent(ORDER));

    const times = (await read(orders)).history.slice(-3).map((e) => e.occurredAt.getTime());
    expect(times[1]).toBeGreaterThan(times[0] ?? Infinity);
    expect(times[2]).toBeGreaterThan(times[1] ?? Infinity);
  });

  it("dates the payment when it was recorded, when that is later than the cancellation", async () => {
    const { consumer, orders } = await cancelled(new Date("2026-07-01T00:00:00.000Z"));

    await consumer.handle(capturedEvent(ORDER));

    const paid = (await read(orders)).history.find((e) => e.type === "payment_received");
    expect(paid?.occurredAt).toEqual(clock.now());
  });

  it("announces nothing: no second cancellation mail, no sale", async () => {
    const { consumer, outbox, sent } = await cancelled();

    await consumer.handle(capturedEvent(ORDER));

    expect(outbox.snapshot()).toHaveLength(sent);
  });

  it("changes nothing the second time", async () => {
    const { consumer, orders } = await cancelled();
    await consumer.handle(capturedEvent(ORDER, "msg-1"));
    const rows = (await read(orders)).history.length;

    await consumer.handle(capturedEvent(ORDER, "msg-2"));

    expect((await read(orders)).history).toHaveLength(rows);
  });

  it("a cancelled order that was closed stays closed", async () => {
    const { consumer, orders } = await cancelled(undefined, true);

    await consumer.handle(capturedEvent(ORDER));

    expect((await read(orders)).status).toBe("closed");
    expect(derivePaymentStatus((await read(orders)).history)).toBe("paid");
  });

  it("an order paid first and cancelled later takes a repeat of its own payment, and refuses another one", async () => {
    const { consumer, orders } = wire();
    await orderAwaitingCapture(orders, ORDER);
    await consumer.handle(capturedEvent(ORDER, "msg-1"));
    const order = await read(orders);
    order.cancelByStaff("evt-cancel", clock.now());
    await orders.save(order, "tenant-a");
    const rows = order.history.length;

    await consumer.handle(capturedEvent(ORDER, "msg-2"));
    await expect(
      consumer.handle({ ...capturedEvent(ORDER, "msg-3"), aggregateId: "intent-2" }),
    ).rejects.toThrow(/another payment/);

    expect((await read(orders)).history).toHaveLength(rows);
    expect((await read(orders)).paymentRef).toBe("intent-1");
  });
});
