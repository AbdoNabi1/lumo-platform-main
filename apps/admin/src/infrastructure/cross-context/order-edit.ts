import {
  ORDER_CANCEL_START_STATUSES,
  type FulfillmentOrderRepository,
} from "@platform/fulfillment";
import {
  StockShortageError,
  type HoldOrderUnits,
  type HoldUnits,
  type OrderUnits,
  type ReleaseOrderUnits,
  type StockShortage,
  type WarehouseRepository,
} from "@platform/inventory";
import {
  derivePaymentStatus,
  isOpenOrder,
  orderEditSnapshot,
  type Order,
  type OrderEdit,
  type OrderEditRepository,
  type OrderItem,
  type OrderRefundRepository,
  type OrderRefundRequestRepository,
  type OrderRepository,
  type OrderTotalsSnapshot,
} from "@platform/orders";
import type {
  PaymentIntent,
  PaymentIntentRepository,
  PaymentIntentRepricer,
} from "@platform/payments";
import type { ReturnRequestRepository } from "@platform/returns";
import type { Clock, IdGenerator } from "@platform/contracts";
import {
  classifyParts,
  labelMayExist,
  readOrderParts,
  type CancelFulfilment,
  type OrderPartsDeps,
} from "./order-cancellation";
import type { LockedOrderState } from "./order-stock-cleanup";

/** Why staff cannot edit an order now; the first that holds, in this order. */
export type EditBlock =
  /** Cancelled or closed. */
  | "closed"
  /** Not a cash-on-delivery payment that nothing has happened to. */
  | "payment"
  /** Something of it left the shop. */
  | "shipped"
  /** A carrier has, or may have, a label for it, or work on it cannot be stopped. */
  | "label"
  /** A refund or a return of it exists. */
  | "records"
  /** It has no totals. */
  | "unsupported";

type EditPayment = Pick<
  PaymentIntent,
  "orderRef" | "provider" | "status" | "charges" | "refunds" | "authorizedAmount"
>;

export interface OrderEditFacts<Payment extends EditPayment = EditPayment> {
  readonly order: Pick<Order, "id" | "history" | "paymentRef" | "items" | "totals">;
  /** `null`: the order has no payment that can be found. */
  readonly payment: Payment | null;
  readonly parts: readonly CancelFulfilment[];
  /** A refund record, a refund request or a return of the order exists. */
  readonly records: boolean;
}

export interface EditVerdict {
  readonly blockedBy: EditBlock | null;
  /** An edit would cancel fulfilments that have not shipped. */
  readonly stopsFulfilment: boolean;
}

function uncollectedCash({ order, payment }: OrderEditFacts): boolean {
  return (
    derivePaymentStatus(order.history) === "pending" &&
    order.paymentRef !== undefined &&
    payment !== null &&
    payment.orderRef === order.id.toString() &&
    payment.provider === "cod" &&
    payment.status.value === "created" &&
    payment.charges.length === 0 &&
    payment.refunds.length === 0 &&
    payment.authorizedAmount === undefined
  );
}

/** The one rule behind the order page's button, the preview and the edit itself. Pure. */
export function editVerdictOf(facts: OrderEditFacts): EditVerdict {
  const { order, parts, records } = facts;
  const { shipped, open } = classifyParts(parts);
  const stopsFulfilment = open.some(({ startable }) => startable);
  const verdict = (blockedBy: EditBlock | null): EditVerdict => ({ blockedBy, stopsFulfilment });
  if (!isOpenOrder(order.history)) return verdict("closed");
  if (!uncollectedCash(facts)) return verdict("payment");
  if (shipped) return verdict("shipped");
  // A parcel of work that was stopped counts too: its courier would collect the old sum.
  if (
    open.some(({ startable }) => !startable) ||
    parts.some(({ shipment }) => labelMayExist(shipment))
  ) {
    return verdict("label");
  }
  const refunded = order.items.some(
    (item) => item.refunded.unfulfilled + item.refunded.fulfilled > 0,
  );
  if (records || refunded) return verdict("records");
  if (order.totals === undefined) return verdict("unsupported");
  return verdict(null);
}

/** More units of one product and variant than the order had; `variantRef` absent on old lines. */
export interface StockRaise {
  readonly productId: string;
  readonly variantRef: string | undefined;
  readonly quantity: number;
}

/**
 * What an edit moves in stock, counted per variant and not per line: a line removed and its variant added back moves
 * only the difference. `release` is `ReleaseOrderUnits`' input: every old line of a product that gives units back, with
 * the units it KEEPS as still needed (old rows without a variant share one count, so a raised line must not claim the
 * units a lowered one gives back).
 */
export function stockChangesOf(
  before: readonly OrderItem[],
  after: readonly OrderItem[],
): { readonly release: readonly OrderUnits[]; readonly raise: readonly StockRaise[] } {
  const keyOf = ({ snapshot }: OrderItem) =>
    JSON.stringify([snapshot.productId, snapshot.variantRef ?? null]);
  const units = new Map<
    string,
    { productId: string; variantRef: string | undefined; old: number; new: number }
  >();
  const count = (items: readonly OrderItem[], side: "old" | "new") => {
    for (const item of items) {
      const { productId, variantRef } = item.snapshot;
      const known = units.get(keyOf(item)) ?? { productId, variantRef, old: 0, new: 0 };
      known[side] += item.quantity;
      units.set(keyOf(item), known);
    }
  };
  count(before, "old");
  count(after, "new");

  const giving = new Set(
    [...units.values()].filter((one) => one.new < one.old).map((one) => one.productId),
  );
  const counted = new Set<string>();
  const release = before
    .filter((item) => giving.has(item.snapshot.productId))
    .map((item) => {
      const key = keyOf(item);
      const first = !counted.has(key);
      counted.add(key);
      const variant = units.get(key);
      return {
        productId: item.snapshot.productId,
        variantId: item.snapshot.variantRef ?? null,
        quantity: first && variant !== undefined ? Math.max(0, variant.old - variant.new) : 0,
        stillNeeded: first && variant !== undefined ? Math.min(variant.old, variant.new) : 0,
      };
    });
  const raise = [...units.values()]
    .filter((one) => one.new > one.old)
    .map(({ productId, variantRef, old, new: now }) => ({
      productId,
      variantRef,
      quantity: now - old,
    }));
  return { release, raise };
}

/** Thrown after writes were made, so that the caller's transaction rolls all of them back. */
export class OrderEditShortageError extends Error {
  constructor(readonly shortages: readonly StockShortage[]) {
    super("ORDER_EDIT_OUT_OF_STOCK");
  }
}

export interface OrderEditSave {
  readonly tenantId: string;
  readonly attemptId: string;
  readonly orderId: string;
  readonly actorId: string;
  readonly reason: string | null;
  /** The version of the order the new lines and totals were worked out from. */
  readonly orderVersion: number;
  readonly items: readonly OrderItem[];
  readonly totals: OrderTotalsSnapshot;
  /** The stock-tracked units to hold, one entry per variant. */
  readonly hold: readonly HoldUnits[];
}

export type OrderEditOutcome =
  | { readonly saved: true; readonly edit: OrderEdit }
  | { readonly saved: false; readonly reason: "order_not_found" | "changed" }
  | { readonly saved: false; readonly reason: "blocked"; readonly blockedBy: EditBlock }
  /** This attempt was stored before: the caller answers from it. */
  | { readonly saved: false; readonly reason: "stored"; readonly edit: OrderEdit };

export interface OrderEditsDeps extends OrderPartsDeps {
  readonly edits: OrderEditRepository;
  readonly orders: Pick<OrderRepository, "findById" | "saveEdited">;
  readonly fulfilments: Pick<FulfillmentOrderRepository, "findAllByOrderRefs" | "save">;
  readonly payments: Pick<PaymentIntentRepository, "findById"> & PaymentIntentRepricer;
  readonly refundRecords: Pick<OrderRefundRepository, "listByOrder">;
  readonly refundRequests: Pick<OrderRefundRequestRepository, "listByOrder">;
  readonly returns: Pick<ReturnRequestRepository, "listByOrderTolerant">;
  readonly release: Pick<ReleaseOrderUnits, "executeIn">;
  readonly hold: Pick<HoldOrderUnits, "executeIn" | "shortagesIn">;
  readonly warehouses: Pick<WarehouseRepository, "list">;
  /** FIRST statement of a save. Production: `lockOrderForStock`. */
  readonly lockOrder: (tx: unknown, tenantId: string, orderId: string) => Promise<LockedOrderState>;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
}

/**
 * Wave 3b-4a: staff edit an unpaid cash order. Under one order lock and in the caller's one transaction: its open
 * fulfilments stop, stock follows the lines, the cash to collect follows the total, the lines are saved and who did it
 * and why is kept. All of it or, on any error, none of it. Never opens a transaction.
 */
export class OrderEdits {
  constructor(private readonly deps: OrderEditsDeps) {}

  /** What the verdict is judged on, read the same way for the page, the preview and the save. */
  async facts(tenantId: string, order: Order, tx: unknown): Promise<OrderEditFacts<PaymentIntent>> {
    const orderId = order.id.toString();
    const payment =
      order.paymentRef === undefined
        ? null
        : await this.deps.payments.findById(order.paymentRef, tenantId, tx);
    const parts = await readOrderParts(this.deps, tenantId, orderId, tx);
    const refunds = await this.deps.refundRecords.listByOrder(tenantId, orderId, tx);
    const requests = await this.deps.refundRequests.listByOrder(orderId, tenantId, tx);
    const returns = await this.deps.returns.listByOrderTolerant(orderId, tenantId, tx);
    const records =
      refunds.length + requests.length + returns.returns.length + returns.unreadable.length > 0;
    return { order, payment, parts, records };
  }

  async verdict(tenantId: string, order: Order, tx: unknown): Promise<EditVerdict> {
    return editVerdictOf(await this.facts(tenantId, order, tx));
  }

  /** The units a hold would refuse now. Writes nothing. */
  async shortages(
    tenantId: string,
    orderId: string,
    units: readonly HoldUnits[],
    tx: unknown,
  ): Promise<readonly StockShortage[]> {
    if (units.length === 0) return [];
    const input = await this.holdInput(tenantId, orderId, units, tx);
    const result = await this.deps.hold.shortagesIn(input, tx);
    if (!result.ok) throw result.error;
    return result.value;
  }

  async save(input: OrderEditSave, tx: unknown): Promise<OrderEditOutcome> {
    const { tenantId, orderId, attemptId } = input;
    const lock = await this.deps.lockOrder(tx, tenantId, orderId);
    if (!lock.exists) return { saved: false, reason: "order_not_found" };
    const known = await this.deps.edits.findByAttempt(attemptId, tenantId, tx);
    if (known !== null) return { saved: false, reason: "stored", edit: known };
    const order = await this.deps.orders.findById(orderId, tenantId, tx);
    if (order === null) return { saved: false, reason: "order_not_found" };
    if (!lock.open) return { saved: false, reason: "blocked", blockedBy: "closed" };
    const facts = await this.facts(tenantId, order, tx);
    const { blockedBy } = editVerdictOf(facts);
    if (blockedBy !== null) return { saved: false, reason: "blocked", blockedBy };
    if (order.version !== input.orderVersion) return { saved: false, reason: "changed" };
    const { payment, parts } = facts;
    const old = order.totals;
    if (payment === null || old === undefined) throw new Error("an editable order lost its facts");

    // Writes from here on: whatever refuses now is thrown, so that all of them are rolled back.
    for (const { fulfilment } of parts) {
      if (!ORDER_CANCEL_START_STATUSES.includes(fulfilment.status.value)) continue;
      fulfilment.cancelForOrder(this.deps.idGenerator.generate(), this.deps.clock.now());
      await this.deps.fulfilments.save(fulfilment, tenantId, tx);
    }
    await this.moveStock(input, order.items, tx);

    const edit: OrderEdit = {
      attemptId,
      orderId,
      actorId: input.actorId,
      reason: input.reason,
      before: orderEditSnapshot(order.items, old),
      after: orderEditSnapshot(input.items, input.totals),
      createdAt: this.deps.clock.now(),
    };
    order.applyEdit({ items: input.items, totals: input.totals });
    // Also when the total stays: the write's version check is what refuses this edit when the cash is confirmed
    // meanwhile, and the confirmation when this commits first.
    payment.reprice(order.totalAmount());
    await this.deps.payments.saveRepriced(payment, tenantId, tx);
    await this.deps.orders.saveEdited(order, tenantId, tx);
    if (!(await this.deps.edits.insertIfAbsent(edit, tenantId, tx))) {
      throw new Error("the edit was stored by another transaction");
    }
    return { saved: true, edit };
  }

  /** Releases first, so that the units given back can be held again. */
  private async moveStock(
    input: OrderEditSave,
    before: readonly OrderItem[],
    tx: unknown,
  ): Promise<void> {
    const { tenantId, orderId } = input;
    const { release } = stockChangesOf(before, input.items);
    if (release.length > 0) {
      const released = await this.deps.release.executeIn(
        { tenantId, orderRef: orderId, units: release },
        tx,
      );
      if (!released.ok) throw released.error;
    }
    if (input.hold.length === 0) return;
    const held = await this.deps.hold.executeIn(
      await this.holdInput(tenantId, orderId, input.hold, tx),
      tx,
    );
    if (held.ok) return;
    if (held.error instanceof StockShortageError) {
      throw new OrderEditShortageError(held.error.shortages);
    }
    throw held.error;
  }

  private async holdInput(
    tenantId: string,
    orderId: string,
    units: readonly HoldUnits[],
    tx: unknown,
  ) {
    const locations = await this.deps.warehouses.list({ first: 100 }, tenantId, tx);
    const locationIds = locations.items
      .filter((warehouse) => warehouse.active)
      .map((warehouse) => warehouse.id.value);
    return { tenantId, orderRef: orderId, locationIds, units };
  }
}
