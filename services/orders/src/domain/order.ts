import {
  AggregateRoot,
  BusinessRuleError,
  isValidCurrencyCode,
  Money,
  UniqueEntityId,
} from "@platform/domain";
import { OrderPaid } from "./events/order-paid.event";
import { OrderPlaced } from "./events/order-placed.event";
import { OrderRefunded } from "./events/order-refunded.event";
import { OrderTransitioned } from "./events/order-transitioned.event";
import { canTransition, OrderEvent, type OrderEventType } from "./order-event";
import type { OrderItem, RefundedUnits } from "./order-item";
import {
  CANCELLED_EVENT_TYPE,
  derivePaymentStatus,
  isOpenOrder,
  PAID_EVENT_TYPES,
} from "./order-statuses";
import { recordedLineDiscounts } from "./refund-quote";
import type { RefundPolicy } from "./refund-policy";
import type { AddressSnapshot } from "./value-objects/address-snapshot";
import type { OrderNumber } from "./value-objects/order-number";
import type { OrderTotalsSnapshot } from "./value-objects/order-totals-snapshot";

export type OrderStatus = OrderEventType;

/** Money was received and the order's own lifecycle has not said that anything shipped. */
const PAID_NOT_SHIPPED: ReadonlySet<OrderEventType> = new Set<OrderEventType>([
  "paid",
  "payment_received",
  "ready_for_fulfillment",
  "fulfillment_requested",
]);

interface OrderProps {
  readonly orderNumber: OrderNumber;
  readonly customerRef: string;
  readonly currency: string;
  items: readonly OrderItem[];
  readonly shippingAddress: AddressSnapshot;
  readonly history: OrderEvent[];
  billingAddress?: AddressSnapshot;
  totals?: OrderTotalsSnapshot;
  checkoutRef?: string;
  paymentRef?: string;
  fulfillmentRef?: string;
}

/**
 * A placed order. Status is **derived** from an append-only history (`placed` → `paid` →
 * `refunded`, or the full Sprint 4.7 lifecycle: `created` → ... → `closed`); each transition
 * appends an `OrderEvent` and raises the matching integration event. Line products are immutable
 * snapshots — no live Catalog/Pricing reference. Orders never captures payment or moves stock
 * itself — `paymentRef`/`fulfillmentRef` are bare references set alongside the corresponding
 * transition, requested via the outbound ports (`application/ports.ts`).
 */
export class Order extends AggregateRoot<OrderProps> {
  static place(
    id: UniqueEntityId,
    orderNumber: OrderNumber,
    customerRef: string,
    currency: string,
    items: readonly OrderItem[],
    shippingAddress: AddressSnapshot,
    eventId: string,
    occurredAt: Date,
  ): Order {
    if (items.length === 0) {
      throw new BusinessRuleError("An order needs at least one item");
    }
    if (!isValidCurrencyCode(currency)) {
      throw new BusinessRuleError(`Invalid order currency "${currency}"`);
    }
    const order = new Order(
      { orderNumber, customerRef, currency, items, shippingAddress, history: [] },
      id,
    );
    order.record("placed", eventId, occurredAt);
    order.addDomainEvent(
      new OrderPlaced(
        { eventId, aggregateId: order.id, occurredAt },
        {
          orderNumber: orderNumber.value,
          customerRef,
          currency,
          totalAmountMinor: order.totalAmount().amountMinor,
          lineCount: items.length,
        },
      ),
    );
    return order;
  }

  /**
   * Creates an order from a Checkout order-draft snapshot (Sprint 4.7) — starts at `created`, the
   * full-lifecycle path's entry point (distinct from the legacy `place()`'s `placed`).
   */
  static createFromCheckout(
    id: UniqueEntityId,
    orderNumber: OrderNumber,
    customerRef: string,
    currency: string,
    items: readonly OrderItem[],
    shippingAddress: AddressSnapshot,
    billingAddress: AddressSnapshot,
    totals: OrderTotalsSnapshot,
    checkoutRef: string,
    eventId: string,
    occurredAt: Date,
  ): Order {
    if (items.length === 0) {
      throw new BusinessRuleError("An order needs at least one item");
    }
    if (!isValidCurrencyCode(currency)) {
      throw new BusinessRuleError(`Invalid order currency "${currency}"`);
    }
    const order = new Order(
      {
        orderNumber,
        customerRef,
        currency,
        items,
        shippingAddress,
        history: [],
        billingAddress,
        totals,
        checkoutRef,
      },
      id,
    );
    order.record("created", eventId, occurredAt);
    order.addDomainEvent(
      new OrderTransitioned(
        { eventId, aggregateId: order.id, occurredAt },
        { orderNumber: orderNumber.value, customerRef, fromStatus: "created", toStatus: "created" },
      ),
    );
    return order;
  }

  /**
   * Rebuilds a persisted order exactly as stored — raises NO domain events (rehydration is not a
   * state change) and carries the persisted `version` for optimistic locking (ADR-0003, G-12).
   * `history` must be the full append-only event log in occurrence order (status derives from it).
   */
  static reconstitute(
    id: UniqueEntityId,
    orderNumber: OrderNumber,
    customerRef: string,
    currency: string,
    items: readonly OrderItem[],
    shippingAddress: AddressSnapshot,
    history: readonly OrderEvent[],
    version: number,
    extra: {
      readonly billingAddress?: AddressSnapshot;
      readonly totals?: OrderTotalsSnapshot;
      readonly checkoutRef?: string;
      readonly paymentRef?: string;
      readonly fulfillmentRef?: string;
    } = {},
  ): Order {
    if (history.length === 0) {
      throw new BusinessRuleError("A persisted order must have at least one history entry");
    }
    return new Order(
      {
        orderNumber,
        customerRef,
        currency,
        items,
        shippingAddress,
        history: [...history],
        billingAddress: extra.billingAddress,
        totals: extra.totals,
        checkoutRef: extra.checkoutRef,
        paymentRef: extra.paymentRef,
        fulfillmentRef: extra.fulfillmentRef,
      },
      id,
      version,
    );
  }

  /**
   * This order with the units its refunds took, by line id. They are stored beside the order, never on its
   * lines, so a repository REPLACES them on every read; the order itself when there is nothing to change.
   */
  withRefundedUnits(units: ReadonlyMap<string, RefundedUnits>): Order {
    const { items, history } = this.props;
    if (
      units.size === 0 &&
      items.every((item) => item.refunded.unfulfilled + item.refunded.fulfilled === 0)
    ) {
      return this;
    }
    return new Order(
      {
        ...this.props,
        history: [...history],
        items: items.map((item) => item.withRefunded(units.get(item.id.toString()))),
      },
      this.id,
      this.version,
    );
  }

  /**
   * Staff edited an order that still waits for its money (wave 3b-4a): these are its lines and totals now. Raises no
   * event and adds no history row. Only `OrderRepository.saveEdited` stores the lines.
   */
  applyEdit(next: { readonly items: readonly OrderItem[]; readonly totals: OrderTotalsSnapshot }) {
    const { items, totals } = next;
    const refuse = (why: string): never => {
      throw new BusinessRuleError(`The order cannot be edited: ${why}`);
    };
    if (!isOpenOrder(this.props.history)) refuse("it is cancelled or closed");
    if (derivePaymentStatus(this.props.history) !== "pending") refuse("its payment was decided");
    if (this.props.totals === undefined) refuse("it has no totals");
    if (items.length === 0) refuse("no line would be left");
    if (new Set(items.map((item) => item.id.toString())).size !== items.length) {
      refuse("a line is there twice");
    }
    const { currency } = this.props;
    if (
      totals.currency !== currency ||
      items.some((item) => item.snapshot.unitPrice.currency !== currency)
    ) {
      refuse("the currency differs");
    }
    const lines = items.map((item) => ({
      unitPriceMinor: item.snapshot.unitPrice.amountMinor,
      quantity: item.quantity,
      discountMinor: item.discountMinor,
    }));
    const gross = lines.reduce((sum, line) => sum + line.unitPriceMinor * line.quantity, 0);
    if (gross !== totals.subtotalMinor) refuse("the lines do not make the subtotal");
    if (recordedLineDiscounts(lines, totals.discountMinor) === null) {
      refuse("the lines' discounts do not make the discount");
    }
    this.props.items = [...items];
    this.props.totals = totals;
  }

  markPaid(paymentRef: string, eventId: string, occurredAt: Date): void {
    if (this.status !== "placed") {
      throw new BusinessRuleError(`Order cannot be paid from status "${this.status}"`);
    }
    this.record("paid", eventId, occurredAt);
    this.addDomainEvent(
      new OrderPaid(
        { eventId, aggregateId: this.id, occurredAt },
        {
          orderNumber: this.props.orderNumber.value,
          customerRef: this.props.customerRef,
          paymentRef,
          currency: this.props.currency,
          totalAmountMinor: this.totalAmount().amountMinor,
        },
      ),
    );
  }

  /**
   * The ONE authoritative "payment completed" path (Sprint A1 — Payment Truth Foundation), used by
   * both the admin backoffice mark-paid action and `PaymentCapturedConsumer`. Delegates to
   * `markPaid` for the legacy lifecycle (`placed` → `paid`, emits `order.paid`); for the checkout/
   * saga lifecycle, drives the generic `transition` to `payment_received` (emits
   * `order.transitioned`) and records `paymentRef` the same way `requestPayment` already does for
   * `payment_requested`. Any other status (already paid/payment_received, or too early in the
   * lifecycle) throws the same `Order cannot be paid from status "…"` shape `markPaid` already uses
   * — one error contract for callers to key idempotency off of across both lifecycles.
   */
  completePayment(paymentRef: string, eventId: string, occurredAt: Date): void {
    if (this.status === "placed") {
      this.markPaid(paymentRef, eventId, occurredAt);
      return;
    }
    if (canTransition(this.status, "payment_received")) {
      this.transition("payment_received", eventId, occurredAt);
      this.props.paymentRef = paymentRef;
      return;
    }
    throw new BusinessRuleError(`Order cannot be paid from status "${this.status}"`);
  }

  /** Whether the order was ever cancelled (it may be closed since). */
  get wasCancelled(): boolean {
    return this.props.history.some((entry) => entry.type === CANCELLED_EVENT_TYPE);
  }

  /**
   * The customer paid after the order was cancelled: their payment page outlives the order (wave 3b-3b). Two rows are
   * added, the payment and then the order's own status again, so the LAST row, which every version of this code reads as
   * the status, still says cancelled and nothing can ship, while the payment reads as received and can be refunded.
   * Raises no event: nobody is told of a second cancellation or of a sale. Returns false when this payment is already
   * recorded.
   */
  recordLatePayment(paymentRef: string, nextEventId: () => string, occurredAt: Date): boolean {
    if (!this.wasCancelled) {
      throw new BusinessRuleError(`Order is not cancelled but "${this.status}"`);
    }
    if (this.props.history.some((entry) => PAID_EVENT_TYPES.includes(entry.type))) {
      if (this.props.paymentRef === paymentRef) return false;
      throw new BusinessRuleError("The cancelled order was already paid by another payment");
    }
    const standing = this.status;
    this.record("payment_received", nextEventId(), occurredAt);
    this.record(standing, nextEventId(), occurredAt);
    this.props.paymentRef = paymentRef;
    return true;
  }

  refund(policy: RefundPolicy, eventId: string, occurredAt: Date): void {
    if (!policy.canRefund(this.status)) {
      throw new BusinessRuleError(`Order is not refundable from status "${this.status}"`);
    }
    this.record("refunded", eventId, occurredAt);
    this.addDomainEvent(
      new OrderRefunded(
        { eventId, aggregateId: this.id, occurredAt },
        {
          orderNumber: this.props.orderNumber.value,
          customerRef: this.props.customerRef,
          currency: this.props.currency,
          totalAmountMinor: this.totalAmount().amountMinor,
        },
      ),
    );
  }

  /** The generic, validated Sprint 4.7 transition — every named method below delegates to this. */
  transition(toStatus: OrderEventType, eventId: string, occurredAt: Date): void {
    const fromStatus = this.status;
    if (!canTransition(fromStatus, toStatus)) {
      throw new BusinessRuleError(`Cannot transition order from "${fromStatus}" to "${toStatus}"`);
    }
    this.move(fromStatus, toStatus, eventId, occurredAt);
  }

  confirm(eventId: string, occurredAt: Date): void {
    this.transition("confirmed", eventId, occurredAt);
  }

  cancel(eventId: string, occurredAt: Date): void {
    this.transition("cancelled", eventId, occurredAt);
  }

  /**
   * Staff cancel the order from its page, also when it is paid but has not shipped. A method of its own: the generic
   * table still refuses a paid order, so a caller that knows nothing of its money cannot cancel one. What shipped is
   * another context's fact; the caller checks it first.
   */
  cancelByStaff(eventId: string, occurredAt: Date): void {
    const fromStatus = this.status;
    if (!this.staffMayCancel) {
      throw new BusinessRuleError(`Cannot cancel an order from "${fromStatus}"`);
    }
    this.move(fromStatus, "cancelled", eventId, occurredAt);
  }

  /** Whether {@link cancelByStaff} accepts the order as its own lifecycle stands. */
  get staffMayCancel(): boolean {
    return canTransition(this.status, "cancelled") || PAID_NOT_SHIPPED.has(this.status);
  }

  hold(eventId: string, occurredAt: Date): void {
    this.transition("held", eventId, occurredAt);
  }

  resume(eventId: string, occurredAt: Date): void {
    this.transition("resumed", eventId, occurredAt);
  }

  markAwaitingPayment(eventId: string, occurredAt: Date): void {
    this.transition("awaiting_payment", eventId, occurredAt);
  }

  /** Records the outbound payment request ref (from `PaymentPort`) alongside the transition. */
  requestPayment(paymentRef: string, eventId: string, occurredAt: Date): void {
    this.transition("payment_requested", eventId, occurredAt);
    this.props.paymentRef = paymentRef;
  }

  markPaymentReceived(eventId: string, occurredAt: Date): void {
    this.transition("payment_received", eventId, occurredAt);
  }

  markPaymentFailed(eventId: string, occurredAt: Date): void {
    this.transition("payment_failed", eventId, occurredAt);
  }

  markReadyForFulfillment(eventId: string, occurredAt: Date): void {
    this.transition("ready_for_fulfillment", eventId, occurredAt);
  }

  /** Records the outbound fulfillment request ref (from `InventoryPort`/`ShippingPort`) alongside the transition. */
  requestFulfillment(fulfillmentRef: string, eventId: string, occurredAt: Date): void {
    this.transition("fulfillment_requested", eventId, occurredAt);
    this.props.fulfillmentRef = fulfillmentRef;
  }

  markFulfilled(eventId: string, occurredAt: Date): void {
    this.transition("fulfilled", eventId, occurredAt);
  }

  markPartiallyFulfilled(eventId: string, occurredAt: Date): void {
    this.transition("partially_fulfilled", eventId, occurredAt);
  }

  markDelivered(eventId: string, occurredAt: Date): void {
    this.transition("delivered", eventId, occurredAt);
  }

  requestReturn(eventId: string, occurredAt: Date): void {
    this.transition("return_requested", eventId, occurredAt);
  }

  markReturned(eventId: string, occurredAt: Date): void {
    this.transition("returned", eventId, occurredAt);
  }

  requestRefund(eventId: string, occurredAt: Date): void {
    this.transition("refund_requested", eventId, occurredAt);
  }

  close(eventId: string, occurredAt: Date): void {
    this.transition("closed", eventId, occurredAt);
  }

  totalAmount(): Money {
    if (this.props.totals !== undefined) {
      return must(Money.create(this.props.totals.totalMinor, this.props.totals.currency));
    }
    return this.props.items.reduce(
      (acc, item) => acc.plus(item.lineTotal),
      Money.zero(this.props.currency),
    );
  }

  get status(): OrderStatus {
    const latest = this.props.history[this.props.history.length - 1];
    if (latest === undefined) {
      throw new BusinessRuleError("Order has no history");
    }
    return latest.type;
  }

  get orderNumber(): OrderNumber {
    return this.props.orderNumber;
  }

  get customerRef(): string {
    return this.props.customerRef;
  }

  get currency(): string {
    return this.props.currency;
  }

  get items(): readonly OrderItem[] {
    return this.props.items;
  }

  get shippingAddress(): AddressSnapshot {
    return this.props.shippingAddress;
  }

  get billingAddress(): AddressSnapshot | undefined {
    return this.props.billingAddress;
  }

  get totals(): OrderTotalsSnapshot | undefined {
    return this.props.totals;
  }

  get checkoutRef(): string | undefined {
    return this.props.checkoutRef;
  }

  get paymentRef(): string | undefined {
    return this.props.paymentRef;
  }

  get fulfillmentRef(): string | undefined {
    return this.props.fulfillmentRef;
  }

  /** The full append-only lifecycle history (persisted verbatim; status derives from its tail). */
  get history(): readonly OrderEvent[] {
    return this.props.history;
  }

  private move(
    fromStatus: OrderEventType,
    toStatus: OrderEventType,
    eventId: string,
    occurredAt: Date,
  ): void {
    this.record(toStatus, eventId, occurredAt);
    this.addDomainEvent(
      new OrderTransitioned(
        { eventId, aggregateId: this.id, occurredAt },
        {
          orderNumber: this.props.orderNumber.value,
          customerRef: this.props.customerRef,
          fromStatus,
          toStatus,
        },
      ),
    );
  }

  /**
   * Dated at least 1 ms after the last row: storage sorts the history by time alone and the LAST row is the status, so
   * two rows of one instant (opening a payment writes three) could be read back in either order.
   */
  private record(type: OrderEventType, eventId: string, occurredAt: Date): void {
    const last = this.props.history.at(-1)?.occurredAt.getTime() ?? -Infinity;
    const at = new Date(Math.max(occurredAt.getTime(), last + 1));
    this.props.history.push(OrderEvent.create(UniqueEntityId.from(eventId), type, at));
  }
}

function must(result: { ok: boolean; value?: Money }): Money {
  if (!result.ok || result.value === undefined) {
    throw new BusinessRuleError("Corrupt order totals snapshot");
  }
  return result.value;
}
