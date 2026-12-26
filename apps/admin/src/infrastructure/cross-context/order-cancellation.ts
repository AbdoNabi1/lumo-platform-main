import {
  classifyFulfilment,
  ORDER_CANCEL_START_STATUSES,
  quantityFulfilmentOf,
  type FulfillmentOrder,
  type FulfillmentOrderRepository,
} from "@platform/fulfillment";
import {
  derivePaymentStatus,
  type Order,
  type OrderCancellation,
  type OrderCancellationRepository,
  type OrderRefundRequest,
  type OrderRepository,
} from "@platform/orders";
import type { Clock, IdGenerator } from "@platform/contracts";
import type { Shipment, ShipmentRepository } from "@platform/shipping";
import type { OrderRefundRequests } from "./order-refund-requests";
import type { RefundFact } from "./order-refund-settlement";
import type { LockedOrderState, OrderStockCleanup } from "./order-stock-cleanup";
import type { OrderRefAliasReader } from "./returns-order-facts.adapter";

/** Why staff cannot cancel an order now. */
export type CancelBlock =
  /** Cancelled, closed, or past what a cancellation can undo. */
  | "closed"
  /** It is paid and some of it left the shop: a return or a refund is the way. */
  | "shipped"
  /** A carrier has, or may have, a label for it: cancel the label first. */
  | "label";

export interface CancelVerdict {
  readonly blockedBy: CancelBlock | null;
  readonly paid: boolean;
  /** Something of it left the shop and it is not paid: cancelling brings none of that back. */
  readonly shippedUnpaid: boolean;
}

/** One fulfilment and the newest parcel made for it. */
export interface CancelFulfilment {
  readonly fulfilment: FulfillmentOrder;
  readonly shipment: Shipment | null;
}

/** Shipment statuses in which no carrier holds a parcel; any other one, or an open label request, may be live. */
const NO_LABEL: ReadonlySet<string> = new Set([
  "created",
  "voided",
  "rejected",
  "cancelled",
  "closed",
]);

export const labelMayExist = (shipment: Shipment | null): boolean =>
  shipment !== null &&
  (!NO_LABEL.has(shipment.status.value) || shipment.pendingLabelAttempt() !== undefined);

/** What an order's work means for a change to it: the cancellation's and the edit's one reading of it. */
export function classifyParts(parts: readonly CancelFulfilment[]): {
  /** Something of the order left the shop or was delivered. */
  readonly shipped: boolean;
  /** Work that has not left; `startable`: it can still be stopped. */
  readonly open: readonly (CancelFulfilment & { readonly startable: boolean })[];
} {
  const classes = parts.map((part) => ({
    ...part,
    kind: classifyFulfilment(quantityFulfilmentOf(part.fulfilment)).class,
    startable: ORDER_CANCEL_START_STATUSES.includes(part.fulfilment.status.value),
  }));
  return {
    shipped: classes.some(({ kind }) => kind === "shipped" || kind === "delivered"),
    open: classes.filter(({ kind }) => kind === "allocated" || kind === "unknown"),
  };
}

export interface OrderPartsDeps {
  readonly fulfilments: Pick<FulfillmentOrderRepository, "findAllByOrderRefs">;
  readonly shipments: Pick<ShipmentRepository, "findByFulfillmentRef">;
  readonly aliases: OrderRefAliasReader;
}

/** Every fulfilment of an order with its parcel, read in the caller's transaction. */
export async function readOrderParts(
  deps: OrderPartsDeps,
  tenantId: string,
  orderId: string,
  tx: unknown,
): Promise<readonly CancelFulfilment[]> {
  const refs = await deps.aliases.aliasesOf(tenantId, orderId, tx);
  const byRef = await deps.fulfilments.findAllByOrderRefs(refs, tenantId, tx);
  const parts: CancelFulfilment[] = [];
  for (const fulfilment of [...byRef.values()].flat()) {
    const ref = fulfilment.id.toString();
    const shipment = await deps.shipments.findByFulfillmentRef(ref, tenantId, tx);
    parts.push({ fulfilment, shipment });
  }
  return parts;
}

/** The one rule behind the order page's button and the cancellation itself. Pure. */
export function cancelVerdictOf(order: Order, parts: readonly CancelFulfilment[]): CancelVerdict {
  const paid = derivePaymentStatus(order.history) === "paid";
  const { shipped, open } = classifyParts(parts);
  const verdict = (blockedBy: CancelBlock | null): CancelVerdict => ({
    blockedBy,
    paid,
    shippedUnpaid: shipped && !paid,
  });
  if (!order.staffMayCancel) return verdict("closed");
  if (paid && shipped) return verdict("shipped");
  if (open.some(({ startable, shipment }) => !startable || labelMayExist(shipment))) {
    return verdict("label");
  }
  return verdict(null);
}

export interface CancelOrderInput {
  readonly tenantId: string;
  readonly cancellation: OrderCancellation;
  /** Whether the order was paid when staff were asked what to do with its money. */
  readonly paid: boolean;
  /** Absent: no money is returned now. The money facts were read just before this transaction, at `now`. */
  readonly refund?: {
    readonly refundKey: string;
    readonly amountMinor: number;
    readonly currency: string;
    readonly refunds: readonly RefundFact[];
    readonly now: Date;
  };
}

export type CancelOrderOutcome =
  | { readonly cancelled: true; readonly refundRequest: OrderRefundRequest | null }
  | {
      readonly cancelled: false;
      readonly reason: "order_not_found" | "money_changed" | CancelBlock;
    }
  /** This order has a cancellation: the caller answers from it. */
  | {
      readonly cancelled: false;
      readonly reason: "already_cancelled";
      readonly cancellation: OrderCancellation;
    };

export interface OrderCancellationsDeps {
  readonly cancellations: OrderCancellationRepository;
  readonly orders: Pick<OrderRepository, "findById" | "save">;
  readonly fulfilments: Pick<FulfillmentOrderRepository, "findAllByOrderRefs" | "save">;
  readonly shipments: Pick<ShipmentRepository, "findByFulfillmentRef">;
  readonly aliases: OrderRefAliasReader;
  readonly refunds: Pick<OrderRefundRequests, "read" | "reserve">;
  readonly stock: Pick<OrderStockCleanup, "cleanupOrder">;
  /** FIRST statement. Production: `lockOrderForStock`. */
  readonly lockOrder: (tx: unknown, tenantId: string, orderId: string) => Promise<LockedOrderState>;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
}

/**
 * Wave 3b-3: staff cancel an order. Under one order lock and in the caller's one transaction: its open fulfilments
 * stop, the refund staff chose is stored (it is SENT after the commit, never here), the order is cancelled, what it
 * held in stock goes back on sale, and who did it and why is kept. All of it or, on any error, none of it.
 */
export class OrderCancellations {
  constructor(private readonly deps: OrderCancellationsDeps) {}

  async verdict(tenantId: string, order: Order, tx: unknown): Promise<CancelVerdict> {
    return cancelVerdictOf(order, await this.parts(tenantId, order.id.toString(), tx));
  }

  async cancel(input: CancelOrderInput, tx: unknown): Promise<CancelOrderOutcome> {
    const { tenantId, cancellation, refund } = input;
    const { orderId } = cancellation;
    const refuse = (reason: "order_not_found" | "money_changed" | CancelBlock) =>
      ({ cancelled: false, reason }) as const;
    const lock = await this.deps.lockOrder(tx, tenantId, orderId);
    if (!lock.exists) return refuse("order_not_found");
    const known = await this.deps.cancellations.findByOrder(orderId, tenantId, tx);
    if (known !== null) {
      return { cancelled: false, reason: "already_cancelled", cancellation: known };
    }
    const order = await this.deps.orders.findById(orderId, tenantId, tx);
    if (order === null) return refuse("order_not_found");
    if (!lock.open) return refuse("closed");
    const parts = await this.parts(tenantId, orderId, tx);
    const { blockedBy, paid } = cancelVerdictOf(order, parts);
    if (blockedBy !== null) return refuse(blockedBy);
    if (paid !== input.paid) return refuse("money_changed");

    for (const { fulfilment } of parts) {
      if (!ORDER_CANCEL_START_STATUSES.includes(fulfilment.status.value)) continue;
      fulfilment.cancelForOrder(this.deps.idGenerator.generate(), this.deps.clock.now());
      await this.deps.fulfilments.save(fulfilment, tenantId, tx);
    }
    // After the fulfilments stopped, so that their units are among what is refunded.
    const refundRequest =
      refund === undefined ? null : await this.storeRefund(tenantId, cancellation, refund, tx);
    order.cancelByStaff(this.deps.idGenerator.generate(), this.deps.clock.now());
    await this.deps.orders.save(order, tenantId, tx);
    await this.deps.stock.cleanupOrder(tenantId, orderId, tx);
    if (!(await this.deps.cancellations.insertIfAbsent(cancellation, tenantId, tx))) {
      throw new Error("the cancellation was stored by another transaction");
    }
    return { cancelled: true, refundRequest };
  }

  private async storeRefund(
    tenantId: string,
    cancellation: OrderCancellation,
    refund: NonNullable<CancelOrderInput["refund"]>,
    tx: unknown,
  ): Promise<OrderRefundRequest> {
    const { orderId, attemptId, note, notifyCustomer, actorId, createdAt } = cancellation;
    const { refundKey, amountMinor, currency, refunds, now } = refund;
    const left = await this.deps.refunds.read(tenantId, orderId, tx);
    if (left === null) throw new Error("the cancelled order cannot be read");
    const { shipping, lines } = left;
    const reserved = await this.deps.refunds.reserve(
      {
        tenantId,
        refundableMinor: amountMinor,
        refunds,
        now,
        request: {
          id: attemptId,
          orderId,
          refundKey,
          amountMinor,
          currency,
          shippingMinor: Math.max(0, shipping.paidMinor - shipping.refundedMinor),
          reason: note,
          notifyCustomer,
          actorId,
          createdAt,
          lines: lines
            .filter((line) => line.unfulfilled > 0)
            .map((line) => ({
              orderItemId: line.orderItemId,
              from: "unfulfilled" as const,
              quantity: line.unfulfilled,
            })),
        },
      },
      tx,
    );
    // Thrown, not returned: the fulfilments above must be rolled back with it.
    if (!reserved.reserved) {
      throw new Error(`the cancelled order's refund could not be stored: ${reserved.reason}`);
    }
    return reserved.request;
  }

  private parts(
    tenantId: string,
    orderId: string,
    tx: unknown,
  ): Promise<readonly CancelFulfilment[]> {
    return readOrderParts(this.deps, tenantId, orderId, tx);
  }
}
