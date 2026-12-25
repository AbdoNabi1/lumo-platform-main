import type { OrderDetailDto } from "@/lib/api/orders";
import {
  count,
  filled,
  flag,
  isRecord,
  nullable,
  oneOf,
  optional,
  shape,
} from "@/lib/returns/check";
import type { RefundActionState } from "./refund-state";

/** Wave 3b-3 — cancelling an order: what the API says about it, and what staff choose. Client-safe. */

export const CANCEL_REASONS = [
  "customer",
  "inventory",
  "fraud",
  "declined",
  "staff",
  "other",
] as const;
export type CancelReason = (typeof CANCEL_REASONS)[number];
export const CANCEL_NOTE_MAX = 500;
export const CANCEL_REFUND_CHOICES = ["now", "later", "none"] as const;
export type CancelRefundChoice = (typeof CANCEL_REFUND_CHOICES)[number];

/** Whether staff may cancel the order now. Absent from an older API. */
export interface OrderCancelDto {
  readonly allowed: boolean;
  /** "shipped", "label" or "closed"; absent when allowed, and when it could not be read. */
  readonly blockedBy?: string;
  readonly paid: boolean;
  /** Not paid, and a parcel is already out. */
  readonly shippedUnpaid: boolean;
}

/** Who cancelled it and why. Absent when it was cancelled another way. */
export interface OrderCancellationDto {
  readonly reason: string;
  readonly note: string | null;
  readonly staffName: string | null;
  readonly notifyCustomer: boolean;
  readonly at: string;
}

const cancelDto = shape({
  allowed: flag,
  blockedBy: optional(filled),
  paid: flag,
  shippedUnpaid: flag,
});
const cancellationDto = shape({
  reason: filled,
  note: nullable(filled),
  staffName: nullable(filled),
  notifyCustomer: flag,
  at: filled,
});
export const isOrderCancelDto = (value: unknown): value is OrderCancelDto => cancelDto(value);
export const isOrderCancellationDto = (value: unknown): value is OrderCancellationDto =>
  cancellationDto(value);

/** What can be done with the money. Only `choose` asks staff; every other one says why there is no choice. */
export type CancelMoney =
  | { readonly kind: "choose"; readonly balanceMinor: number }
  /** Nothing was received. */
  | { readonly kind: "none" }
  | { readonly kind: "nothing_left" }
  /** An earlier refund is not confirmed: what is left is not known. */
  | { readonly kind: "unconfirmed" }
  /** Paid, without a payment here that could be refunded. */
  | { readonly kind: "unlinked" };

type MoneyFacts = Pick<
  OrderDetailDto,
  | "cancel"
  | "paymentRef"
  | "unconfirmedRefund"
  | "canRefund"
  | "refundable"
  | "refundableBalanceMinor"
>;

export function cancelMoneyOf(order: MoneyFacts): CancelMoney {
  if (order.cancel?.paid !== true) return { kind: "none" };
  if (order.unconfirmedRefund !== undefined) return { kind: "unconfirmed" };
  if (order.paymentRef === null) return { kind: "unlinked" };
  const balanceMinor = order.refundableBalanceMinor ?? 0;
  return (order.canRefund ?? order.refundable) && balanceMinor > 0
    ? { kind: "choose", balanceMinor }
    : { kind: "nothing_left" };
}

/** What "Cancel order" shows and asks. */
export interface OrderCancelFacts {
  readonly allowed: boolean;
  readonly blockedBy?: string;
  readonly shippedUnpaid: boolean;
  readonly money: CancelMoney;
  readonly currency: string;
  readonly provider: string | null;
}

/** `undefined`: an older API, where the order's status decides as before. */
export function orderCancelFacts(order: OrderDetailDto): OrderCancelFacts | undefined {
  const { cancel } = order;
  if (cancel === undefined) return undefined;
  return {
    allowed: cancel.allowed,
    ...(cancel.blockedBy === undefined ? {} : { blockedBy: cancel.blockedBy }),
    shippedUnpaid: cancel.shippedUnpaid,
    money: cancelMoneyOf(order),
    currency: order.currency,
    provider: order.paymentProvider,
  };
}

/** What became of the money once the order was cancelled. */
export interface CancelledRefund {
  readonly state: "none" | "later" | "refunded" | "unconfirmed" | "refused";
  readonly amountMinor?: number;
  readonly currency?: string;
}
const cancelledRefund = shape({
  state: oneOf("none", "later", "refunded", "unconfirmed", "refused"),
  amountMinor: optional(count),
  currency: optional(filled),
});

export interface OrderCancelAnswer {
  readonly orderId: string;
  readonly status: "cancelled";
  readonly refund: CancelledRefund;
}
export function orderCancelAnswer(orderId: string) {
  return (value: unknown): value is OrderCancelAnswer =>
    isRecord(value) &&
    value["orderId"] === orderId &&
    value["status"] === "cancelled" &&
    cancelledRefund(value["refund"]);
}

/** What the form is answered: the order is cancelled whatever happened to its money, or why it is not. */
export type OrderCancelState =
  | { readonly status: "idle" }
  | { readonly status: "cancelled"; readonly refund: CancelledRefund }
  | Extract<RefundActionState, { readonly status: "error" }>;
